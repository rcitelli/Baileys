#!/usr/bin/env bash
# Vigia do hub (roda no HOST, por um timer do systemd, a cada minuto).
#
# O Docker reinicia o contêiner que MORRE (restart: unless-stopped), mas não o que fica
# vivo e travado: o healthcheck só marca "unhealthy". Este vigia fecha esse buraco:
#   - /health sem responder por FALHAS_PARA_REINICIAR minutos seguidos -> docker restart
# Reinício não apaga credenciais (ficam no volume data/): as linhas voltam sozinhas.
# Entre dois reinícios espera ao menos INTERVALO_MIN_S para não entrar em laço.
set -u
CONTAINER="${BAILEYS_CONTAINER:-baileys-server}"
URL="${BAILEYS_HEALTH_URL:-http://127.0.0.1:3000/health}"
FALHAS_PARA_REINICIAR="${BAILEYS_FALHAS:-3}"
INTERVALO_MIN_S="${BAILEYS_INTERVALO_MIN_S:-600}"
ESTADO_DIR="${BAILEYS_VIGIA_DIR:-/var/lib/baileys-vigia}"
mkdir -p "$ESTADO_DIR"
FALHAS_F="$ESTADO_DIR/falhas"; ULTIMO_F="$ESTADO_DIR/ultimo_reinicio"
log() { logger -t baileys-vigia "$*"; echo "$*"; }

estado=$(docker inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null || echo ausente)
case "$estado" in
	ausente) log "contêiner $CONTAINER não existe; nada a fazer"; exit 0 ;;
	# Parado: quem morre o Docker já reinicia (unless-stopped); parado por `docker stop` é proposital.
	exited|dead|restarting|created|paused) exit 0 ;;
esac

if curl -fsS -m 10 "$URL" >/dev/null 2>&1; then
	echo 0 > "$FALHAS_F"; exit 0
fi

falhas=$(( $(cat "$FALHAS_F" 2>/dev/null || echo 0) + 1 ))
echo "$falhas" > "$FALHAS_F"
log "health do $CONTAINER sem resposta ($falhas/$FALHAS_PARA_REINICIAR)"
[ "$falhas" -lt "$FALHAS_PARA_REINICIAR" ] && exit 0

agora=$(date +%s); ultimo=$(cat "$ULTIMO_F" 2>/dev/null || echo 0)
if [ $((agora - ultimo)) -lt "$INTERVALO_MIN_S" ]; then
	log "reinício recente (há $((agora - ultimo)) s); aguardando"; exit 0
fi
log "reiniciando $CONTAINER: $falhas falhas seguidas do health"
echo "$agora" > "$ULTIMO_F"; echo 0 > "$FALHAS_F"
docker restart -t 20 "$CONTAINER" >/dev/null
