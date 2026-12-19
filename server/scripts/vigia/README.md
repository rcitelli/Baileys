# Vigia do hub (host)

O Docker reinicia o contêiner que morre, mas não o que trava vivo. O vigia roda no host a
cada minuto: se o `/health` não responder por 3 minutos seguidos, reinicia o contêiner (no
máximo um reinício a cada 10 min). Contêiner parado não é tocado: o que morre o próprio Docker
reinicia (`restart: unless-stopped`) e o parado com `docker stop` foi de propósito. Registro: `journalctl -t baileys-vigia`.

Instalação:

```bash
sudo install -m 755 server/scripts/vigia/baileys-vigia.sh /usr/local/bin/baileys-vigia
sudo install -m 644 server/scripts/vigia/baileys-vigia.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now baileys-vigia.timer
```
