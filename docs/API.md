# API e protocolo de mensagens

## HTTP

| Método | Rota | Autorização | Descrição |
|---|---|---|---|
| GET | `/api/health` | Não | Diagnóstico, versão e `mediaEnabled` |
| POST | `/api/rooms` | Código beta | `{ name, host, betaCode }` => `{ roomId, token, memberId }` |
| POST | `/api/rooms/:id/join` | Convite individual | `{ name, inviteToken }` => token de jogador |
| POST | `/api/rooms/:id/invites` | Bearer + mestre | Emite `{ inviteId, inviteToken, expiresAt }` |
| GET | `/api/rooms/:id/invites` | Bearer + mestre | Metadados e estado dos convites; nunca retorna o segredo |
| DELETE | `/api/rooms/:id/invites/:inviteId` | Bearer + mestre | Revoga um convite ainda ativo |
| GET | `/api/rooms/:id/state` | Bearer | Estado da mesa (snapshot) |
| GET | `/api/rooms/:id/ws` | Subprotocolo WebSocket | Conexão ao vivo |
| POST | `/api/rooms/:id/media?kind=portrait` | Bearer | Corpo binário de imagem => `{ mediaId }` |
| POST | `/api/rooms/:id/media?kind=map` | Bearer + mestre | Corpo binário de imagem => `{ mediaId }` |
| GET | `/api/rooms/:id/media/:uuid` | Bearer | Imagem privada (arquivo) |

`Authorization: Bearer <token>` é a autenticação para requisições HTTP. O WebSocket usa `Sec-WebSocket-Protocol: arcane-v1, auth.<token>` para evitar token de sessão na URL.

Convites duram 48 horas, têm uso único, e não admitem entrada usando somente o código da sala. O segredo vai no fragmento da URL, não na query. Com `mediaEnabled: false`, tentativas de upload retornam 503; o tabuleiro de grade continua funcional.

## Eventos recebidos pelo Durable Object

- `{ "type": "setJoinOpen", "open": false }`: mestre pausa a entrada por convite.
- `{ "type": "kick", "targetId": "uuid-do-jogador" }`: mestre revoga a sessão e fecha os sockets do jogador.
- O mestre pode recolher o mapa ativo com `{ "type": "map", "mediaId": null }` (quando houver mídia).

```json
{ "type": "chat", "text": "Lanço uma tocha no corredor." }
```
```json
{ "type": "roll", "faces": 20 }
```
```json
{ "type": "move", "targetId": "uuid-membro", "x": 37.2, "y": 64.1 }
```
```json
{ "type": "character", "character": { "name": "Kael", "ancestry": "Humano", "className": "Guerreiro", "level": 1, "hp": 10, "maxHp": 10, "ac": 12, "attributes": { "str": 14, "dex": 12, "con": 11, "int": 10, "wis": 10, "cha": 9 }, "story": "...", "photoId": null } }
```
```json
{ "type": "map", "mediaId": "uuid-da-imagem" }
```

## Eventos enviados ao navegador

Para simplificar o MVP, toda alteração relevante publica um snapshot completo do estado atual:

```json
{ "type": "snapshot", "state": { "id": "AABBCCDDEEFF00", "name": "Aventura", "mapId": null, "joinOpen": true, "me": "uuid", "members": [], "chat": [] } }
```

O cliente usa os IDs para atualizar posições e mídia. Antes de aumentar o número de participantes, mudar para eventos incrementais e controle de frequência de envio.
