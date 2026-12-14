# Arquitetura | Arcane Table 0.3 (beta fechada)

## Caminho principal

```mermaid
flowchart LR
    A[Jogador - navegador] -->|HTTPS e WebSocket| B[Cloudflare Worker]
    M[Mestre - navegador] -->|HTTPS e WebSocket| B
    B -->|RPC e upgrade WebSocket| D[Durable Object por sala]
    D --> S[(SQLite persistente por sala)]
    B -.->|Apenas com binding MEDIA| R[(R2 privado - mapas e fotos)]
```

Na beta sem o binding `MEDIA`, o tabuleiro usa grade e tokens com letras. Chat, fichas, posições e convites não precisam de R2.

### Modelo de dados

**Sala:** id aleatório, nome, id do mapa ativo, entrada aberta/fechada e convites individuais com validade e estado.

**Membro:** id, nome de exibição, papel (mestre/jogador), hash SHA-256 do token aleatório, ficha opcional e posição `(x,y)` em percentuais do tabuleiro.

**Ficha:** nome, espécie, classe, nível, PV atual/máx., CA, seis atributos, história e ID do retrato.

**Mensagens:** id, autor, tipo (texto/rolagem/sistema), conteúdo e timestamp. Limite de retenção: 120.

**Mídia opcional:** id (UUID), tipo (retrato ou mapa), ID de quem enviou. Com R2 habilitado, o objeto fica em `SALA/UUID`.

## Permissões

| Ação | Mestre | Jogador |
|---|---|---|
| Criar sala | Com o código beta | Não |
| Entrar com convite individual | — | Até oito jogadores ativos |
| Emitir e revogar convite ativo | Sim | Não |
| Pausar entradas e remover jogador | Sim | Não |
| Enviar chat/rolar dados | Sim | Sim |
| Criar/editar ficha própria | Sim | Sim |
| Mover seu token | Sim | Sim |
| Mover token de outro jogador | Sim | Não |
| Enviar foto para sua ficha | Com mídia habilitada | Com mídia habilitada |
| Enviar/trocar mapa | Com mídia habilitada | Não |

A identidade do membro não é enviada pelo cliente como autoridade: o servidor a deduz do token de sessão validado. A UI não é o mecanismo de segurança.

## Fluxo de entrada

1. Criador chama `POST /api/rooms` com o código beta. Recebe `roomId` e o token de sessão do mestre.
2. O mestre emite um convite individual, válido por 48 horas e de uso único. O link usa `?room=<codigo>#invite=<segredo-do-convite>`, sem token de sessão.
3. O jogador usa o convite em `POST /api/rooms/:room/join` e recebe um token de sessão próprio. O código da sala sozinho não permite entrar.
4. Ambos pedem o estado autenticado e abrem WebSocket com subprotocolos `arcane-v1` e `auth.<token>`.
5. O Durable Object verifica a sessão, aceita a conexão e envia snapshots de ficha, chat, rolagem e posição.

Fechar entradas impede novos ingressos sem encerrar sessões existentes. Revogar um convite ativo impede seu uso; para encerrar uma sessão já aberta, o mestre remove o jogador. Isso invalida a sessão e fecha as conexões desse jogador.

## Uploads opcionais

Só estão disponíveis com o binding privado `MEDIA` configurado. Sem ele, `GET /api/health` informa `mediaEnabled: false` e uploads retornam 503 nas requisições válidas.

1. Cliente seleciona JPG/PNG/WebP.
2. POST autenticado com corpo binário para `/api/rooms/:id/media?kind=portrait|map`.
3. Worker verifica sessão, permissão, limite e bytes iniciais do formato.
4. Worker grava no R2 privado e registra metadados no Durable Object.
5. Outros membros autorizados fazem fetch autenticado para mídia exibida na sala. O navegador converte a resposta em Blob URL. Não há URL pública do bucket.

## Evolução planejada

- **Entregue na 0.3:** grade, mobilidade por teclado/toque, convites de uso único, controle de entrada e expulsão.
- **Não entregue:** backup/exportação de sala, múltiplos mapas, zoom, inventário e cenas.
- **Ideias futuras:** iniciativa, modificadores em rolagens, histórico de combate, névoa de guerra, iluminação e ambientação sonora opcional. Sem datas ou versões comprometidas.

## Decisões de escopo

**Sem 3D**, sem áudio/vídeo integrado e sem IA obrigatória. O tabuleiro representa a aventura, não tenta substituir o mestre. O SQLite por Durable Object persiste cada sala sem exigir D1. Essa escolha não implica sincronização de contas ou exportação.

Veja [as rotas e mensagens](API.md) e [o roteiro de teste local](../README.md#rodar-e-testar-localmente).
