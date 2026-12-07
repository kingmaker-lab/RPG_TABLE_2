# 🐉 Arcane Table | The Workshop

**0.3 · beta fechada.** Mesa de RPG 2D pelo navegador para até **1 mestre + 8 jogadores** por sala. Não depende de R2 no ambiente de beta.

- **Mestre:** abre sala com um código privado de criação, emite e revoga convites individuais e pode fechar entradas ou remover participantes. O código do mestre **não** é para compartilhar.
- **Jogador:** abre seu link individual, informa o nome e entra. Convites expiram em 48 horas e funcionam uma só vez. Reabrir a mesma sala no mesmo navegador reutiliza a sessão; para trocar de dispositivo sem a sessão, solicite novo convite.
- **Mesa:** fichas com PV, CA, atributos e modificadores, chat, dados gerados pelo servidor e tokens na grade. Mobilidade por arrasto, setas, botões direcionais e toque.
- **Sem upload de imagens na beta pública:** mesa usa grade e tokens com letras. Mapas enviados e retratos ficam para uma fase posterior; o servidor ainda suporta mídia privada quando existe um binding R2 autorizado.

## Rodar e testar localmente

Node.js 22.18+ e npm. O criador de fichas anterior permanece em `legacy/criador-v01.html`.

```bash
npm ci
npm run check
printf 'BETA_CODE=codigo-local-ficticio\n' > .dev.vars
npm run dev -- --host 127.0.0.1
```

Abra a URL informada, crie uma mesa e gere um link por jogadora/jogador. Para verificar o ingresso como outra pessoa, abra o convite em uma janela anônima ou perfil separado. Em outro terminal, com o servidor rodando:

```bash
ARCANE_BETA_CODE=codigo-local-ficticio npm run test:integration
npm run build:beta
```

`build:beta` gera `dist/arcane-table-beta.mjs` a partir do build do Vite. O módulo reúne os arquivos da interface e o Worker, sem chaves ou dados de jogadores. `.dev.vars` é local e não deve ser versionado.

## Dados e limites

Código de criação em segredo do Worker; ficha, posição, convite e chat ficam no Durable Object SQLite da sala. O link de convite guarda o token no fragmento; na entrada, o cliente o envia por POST. O servidor armazena o hash do token, não o token recuperável. O chat guarda as últimas 120 mensagens. Sessões dependem do navegador; a beta não tem cadastro permanente, exportação ou recuperação de conta, e não é uma implementação completa de D&D 5e. Use dados fictícios no teste.

- [Arquitetura e permissões](docs/ARQUITETURA.md)
- [API e WebSocket](docs/API.md)
