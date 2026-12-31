# Sobre este fork

Este repositório é um **fork** de
[**WhiskeySockets/Baileys**](https://github.com/WhiskeySockets/Baileys) — a biblioteca
original permanece **intacta** em `src/`, `WAProto/`, `Example/` etc.

## O que foi adicionado

| Adição | Local | Descrição |
|---|---|---|
| Servidor / Painel / API | [`server/`](server/README.md) | Servidor central multi-sessão de WhatsApp: painel web com QR code, API REST e webhooks por sessão, com login via Cloudflare Access. Roda em Docker. |

Todas as adições ficam **fora** do código da biblioteca, para que o fork continue fácil de
manter e sincronizar com o projeto original.

## Créditos e licença

O crédito da biblioteca é do projeto original (Rajeh Taher / WhiskeySockets e
contribuidores), sob licença MIT — veja [`LICENSE`](LICENSE). Este fork mantém a mesma
licença e a política de uso responsável descrita em
[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

## Mantendo-se atualizado com o upstream

```bash
# configurar o remote do projeto original (uma única vez)
git remote add upstream https://github.com/WhiskeySockets/Baileys.git

# trazer as atualizações
git fetch upstream
git merge upstream/master        # ou a tag/branch desejada, ex.: v7.0.0

# recompilar a biblioteca (o servidor consome ../lib)
yarn install && yarn build
```

Como as adições deste fork vivem em `server/` (e em arquivos próprios como este), os merges
do upstream raramente geram conflitos — quando geram, ficam restritos aos arquivos da
biblioteca. Acompanhe os lançamentos originais em
<https://github.com/WhiskeySockets/Baileys/releases>.

## Correções do upstream aplicadas antes do lançamento oficial

Quando o projeto original tem uma correção importante que ainda não chegou ao `master`, ela é
trazida para cá **sem alterar o conteúdo**. Assim, quando o upstream lançar a versão, o merge
tende a ser trivial.

- **Conversas recentes sob pedido** (#3286, `fetchRecentConversations`, no upstream desde 22/12/2026): some na próxima sincronização.

As duas que existiam (#2751, assinaturas, e a versão do WhatsApp Web) já
estão no upstream desde a sincronização com a **v7.2.4** (19/12/2026).

## Correções nossas na biblioteca

Exceção à regra de não mexer no `src/`: confira a cada sincronização com o upstream.

- **Aviso do próprio celular que não abre** (`messages-recv.ts`, `handleMessage`, 30/12/2026): o upstream responde
  `peer_msg` ("recebido") mesmo sem abrir, o pacote se perde e o celular mostra "não foi possível terminar a
  sincronização". Aqui se pede o reenvio, já com chaves novas. Teste: `peer-retry.test.ts`.

## Estrutura desde a v7.2.4 (monorepo)

O upstream virou um monorepo **pnpm** (`packages/baileys`, `libsignal`, `proto`, `core`,
`voip`). O `server/Dockerfile` instala com `pnpm install --frozen-lockfile`, compila
`libsignal` + `baileys` e usa `pnpm --filter baileys deploy --prod --legacy` para montar
`lib/` + `node_modules/` no mesmo formato que o servidor sempre consumiu (`../../lib`).
O `baileys-core` (ponte WASM) vem pré-compilado do registro, conferido pelo `dist.sha256`.

Para sincronizar de novo: `git fetch upstream --tags && git merge vX.Y.Z`. Conflitos ficam nos
arquivos da biblioteca (fique com o upstream) e em `.gitignore`/`.dockerignore` (mantenha as
linhas do `server/`).
