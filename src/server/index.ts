import { DurableObject } from 'cloudflare:workers';

interface Env {
  ROOMS: DurableObjectNamespace<GameRoom>;
  MEDIA?: R2Bucket;
  BETA_CODE?: string;
}

type Role = 'mestre' | 'jogador';
type Kind = 'portrait' | 'map';
type Attrs = { str: number; dex: number; con: number; int: number; wis: number; cha: number };
type Character = {
  name: string; ancestry: string; className: string; level: number;
  hp: number; maxHp: number; ac: number; story: string; photoId: string | null; attributes: Attrs;
};
type PublicMember = { id: string; name: string; role: Role; character: Character | null; x: number; y: number; online: boolean };
type ChatMessage = { id: string; memberId: string; sender: string; kind: 'chat' | 'roll' | 'system'; text: string; createdAt: number };
type RoomView = { id: string; name: string; mapId: string | null; joinOpen: boolean; me: string; members: PublicMember[]; chat: ChatMessage[] };
type MemberRow = { id: string; name: string; role: Role; token_hash: string; character: string | null; x: number; y: number };
type MediaRow = { id: string; kind: Kind; owner_id: string };
type RoomRow = { id: string; name: string; map_id: string | null };
type WsAttachment = { memberId: string };
type JoinResult = { memberId: string; error?: string; status?: 403 | 404 | 409 };
type InviteRow = { id: string; created_at: number; expires_at: number; used_at: number | null; revoked_at: number | null };
type InviteStatus = 'active' | 'used' | 'revoked' | 'expired';
type PublicInvite = { inviteId: string; createdAt: number; expiresAt: number; status: InviteStatus };
type NewInvite = { inviteId: string; inviteToken: string; expiresAt: number };
type InviteError = { status: 401 | 403 | 404 | 409 | 429; message: string };
const INVITE_LIFETIME = 48 * 60 * 60 * 1000;
const INVITE_ACTIVE_MAX = 16;
const INVITE_HISTORY_MAX = 64;
const INVITE_ISSUE_PER_MINUTE = 8;
const SECRET_FORMAT = /^[a-f0-9]{64}$/;
const activeInvite = (row: InviteRow, now: number) => row.used_at === null && row.revoked_at === null && row.expires_at > now;
const inviteStatus = (row: InviteRow, now: number): InviteStatus =>
  row.used_at !== null ? 'used' : row.revoked_at !== null ? 'revoked' : row.expires_at <= now ? 'expired' : 'active';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const ACTIVE_MEMBERS = 'NOT EXISTS (SELECT 1 FROM revoked_members r WHERE r.member_id = members.id)';
const MAX_RECIPIENT_SOCKETS = 3;
const WS_WINDOW_MS = 10_000;
const WS_MESSAGE_LIMIT = 40;
const BODY_JSON_LIMIT = 4096;
const uploadQuota = { portrait: 8, map: 12 } as const;

const err = (reason: string, status = 400) => Response.json({ error: reason }, { status, headers: { 'Cache-Control': 'no-store' } });
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const sane = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const bounded = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof value === 'number' || (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)) ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};
const token = () => {
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  return Array.from(arr, (x) => x.toString(16).padStart(2, '0')).join('');
};
const code = () => {
  const arr = new Uint8Array(7);
  crypto.getRandomValues(arr);
  return Array.from(arr, (x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
};
const hash = async (value: string) => {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf), x => x.toString(16).padStart(2, '0')).join('');
};

function normalizeCharacter(data: unknown): Character | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  const name = sane(d.name, 60);
  if (!name) return null;
  const attrs = (d.attributes && typeof d.attributes === 'object' ? d.attributes : {}) as Record<string, unknown>;
  const maxHp = bounded(d.maxHp, 1, 999, 10);
  return {
    name, ancestry: sane(d.ancestry, 40), className: sane(d.className, 40),
    level: bounded(d.level, 1, 20, 1), maxHp,
    hp: bounded(d.hp, 0, maxHp, maxHp), ac: bounded(d.ac, 0, 99, 10),
    story: sane(d.story, 1200), photoId: typeof d.photoId === 'string' && UUID.test(d.photoId) ? d.photoId : null,
    attributes: {
      str: bounded(attrs.str, 1, 30, 10), dex: bounded(attrs.dex, 1, 30, 10),
      con: bounded(attrs.con, 1, 30, 10), int: bounded(attrs.int, 1, 30, 10),
      wis: bounded(attrs.wis, 1, 30, 10), cha: bounded(attrs.cha, 1, 30, 10),
    },
  };
}

function safeImage(bytes: Uint8Array, declared: string): boolean {
  const png = bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => bytes[i] === n);
  const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const riff = bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP';
  return (declared === 'image/png' && png) || (declared === 'image/jpeg' && jpeg) || (declared === 'image/webp' && riff);
}

class BodyError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
async function readBounded(request: Request, max: number): Promise<Uint8Array> {
  const length = request.headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > max)) {
    throw new BodyError('Conteúdo maior que o limite permitido.', 413);
  }
  if (!request.body) throw new BodyError('Conteúdo ausente.', 400);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > max) {
        void reader.cancel().catch(() => {});
        throw new BodyError('Conteúdo maior que o limite permitido.', 413);
      }
      parts.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.byteLength; }
  return result;
}
async function readJson(request: Request): Promise<Record<string, unknown>> {
  const mime = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (mime !== 'application/json') throw new BodyError('Envie JSON.', 415);
  const bytes = await readBounded(request, BODY_JSON_LIMIT);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new BodyError('JSON inválido.', 400); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new BodyError('JSON inválido.', 400);
  return value as Record<string, unknown>;
}
async function betaMatches(expected: string, supplied: unknown): Promise<boolean> {
  if (typeof supplied !== 'string' || supplied.length > 256) return false;
  const [a, b] = await Promise.all([hash(expected), hash(supplied)]);
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

export class GameRoom extends DurableObject<Env> {
  private readonly wsLimits = new Map<string, { starts: number; count: number }>();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      // Uma instrução por chamada, compatível com a API SQLite do Durable Object.
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS room (id TEXT PRIMARY KEY, name TEXT NOT NULL, map_id TEXT)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, character TEXT, x REAL NOT NULL DEFAULT 50, y REAL NOT NULL DEFAULT 50)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS chat (id TEXT PRIMARY KEY, member_id TEXT NOT NULL, sender TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, kind TEXT NOT NULL, owner_id TEXT NOT NULL)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS room_controls (id INTEGER PRIMARY KEY CHECK (id = 1), join_open INTEGER NOT NULL CHECK (join_open IN (0, 1)))');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS revoked_members (member_id TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS ingress_window (id INTEGER PRIMARY KEY CHECK (id = 1), begins_at INTEGER NOT NULL, count INTEGER NOT NULL)');
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS room_invites (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, revoked_at INTEGER)');
    });
  }

  private room(): RoomRow | undefined {
    return this.ctx.storage.sql.exec<RoomRow>('SELECT * FROM room LIMIT 1').toArray()[0];
  }
  private memberById(id: string): MemberRow | undefined {
    return this.ctx.storage.sql.exec<MemberRow>(`SELECT * FROM members WHERE id = ? AND ${ACTIVE_MEMBERS}`, id).toArray()[0];
  }
  private async memberByToken(secret: string): Promise<MemberRow | undefined> {
    if (!SECRET_FORMAT.test(secret)) return undefined;
    return this.ctx.storage.sql.exec<MemberRow>(`SELECT * FROM members WHERE token_hash = ? AND ${ACTIVE_MEMBERS}`, await hash(secret)).toArray()[0];
  }
  private mediaRow(id: string): MediaRow | undefined {
    return this.ctx.storage.sql.exec<MediaRow>('SELECT * FROM media WHERE id = ?', id).toArray()[0];
  }
  private joinOpen(): boolean {
    return this.ctx.storage.sql.exec<{ join_open: number }>('SELECT join_open FROM room_controls WHERE id = 1').toArray()[0]?.join_open !== 0;
  }
  async allowIngress(windowMs: number, max: number): Promise<boolean> {
    const now = Date.now();
    const previous = this.ctx.storage.sql.exec<{ begins_at: number; count: number }>('SELECT begins_at, count FROM ingress_window WHERE id = 1').toArray()[0];
    if (!previous || now - previous.begins_at >= windowMs) {
      this.ctx.storage.sql.exec('INSERT INTO ingress_window(id,begins_at,count) VALUES (1,?,1) ON CONFLICT(id) DO UPDATE SET begins_at=excluded.begins_at,count=1', now);
      return true;
    }
    if (previous.count >= max) return false;
    this.ctx.storage.sql.exec('UPDATE ingress_window SET count = count + 1 WHERE id = 1');
    return true;
  }
  private publicState(me: string, exclude?: WebSocket): RoomView {
    const info = this.room();
    if (!info) throw new Error('Mesa não encontrada');
    const live = new Set(this.ctx.getWebSockets().filter(ws => ws !== exclude && ws.readyState === 1).map(ws => (ws.deserializeAttachment() as WsAttachment | null)?.memberId).filter(Boolean));
    const members = this.ctx.storage.sql.exec<MemberRow>(`SELECT * FROM members WHERE ${ACTIVE_MEMBERS} ORDER BY role ASC, name ASC`).toArray();
    const chat = this.ctx.storage.sql.exec<{id:string;member_id:string;sender:string;kind:ChatMessage['kind'];text:string;created_at:number}>(
      'SELECT * FROM chat ORDER BY rowid DESC LIMIT 80'
    ).toArray().reverse().map(m => ({ id: m.id, memberId: m.member_id, sender: m.sender, kind: m.kind, text: m.text, createdAt: m.created_at }));
    return {
      id: info.id, name: info.name, mapId: info.map_id, joinOpen: this.joinOpen(), me,
      members: members.map(m => ({
        id: m.id, name: m.name, role: m.role,
        character: m.character ? JSON.parse(m.character) as Character : null,
        x: m.x, y: m.y, online: live.has(m.id),
      })), chat,
    };
  }
  private pushStates(exclude?: WebSocket): void {
    const peers = this.ctx.getWebSockets().filter(ws => ws !== exclude && ws.readyState === 1);
    if (!peers.length) return;
    const state = this.publicState('', exclude);
    const active = new Set(state.members.map(member => member.id));
    for (const ws of peers) {
      const attach = ws.deserializeAttachment() as WsAttachment | null;
      if (!attach?.memberId || !active.has(attach.memberId)) continue;
      try { ws.send(JSON.stringify({ type: 'snapshot', state: { ...state, me: attach.memberId } })); }
      catch { /* A conexão caiu, o runtime fechará o socket. */ }
    }
  }
  private allowWs(memberId: string): 'allow' | 'warn' | 'drop' {
    const now = Date.now();
    const previous = this.wsLimits.get(memberId);
    if (!previous || now - previous.starts >= WS_WINDOW_MS) {
      this.wsLimits.set(memberId, { starts: now, count: 1 });
      return 'allow';
    }
    if (previous.count > WS_MESSAGE_LIMIT) return 'drop';
    previous.count++;
    return previous.count > WS_MESSAGE_LIMIT ? 'warn' : 'allow';
  }
  private addChat(memberId: string, sender: string, kind: ChatMessage['kind'], text: string): void {
    this.ctx.storage.sql.exec('INSERT INTO chat VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), memberId, sender, kind, text, Date.now());
    // Retém apenas 120 mensagens para manter este MVP leve.
    this.ctx.storage.sql.exec('DELETE FROM chat WHERE rowid NOT IN (SELECT rowid FROM chat ORDER BY rowid DESC LIMIT 120)');
  }

  async initialize(roomId: string, roomName: string, masterName: string, secret: string): Promise<{ memberId: string } | null> {
    const memberId = crypto.randomUUID();
    const tokenHash = await hash(secret);
    if (this.room()) return null;
    return this.ctx.storage.transactionSync(() => {
      if (this.room()) return null;
      this.ctx.storage.sql.exec('INSERT INTO room (id, name, map_id) VALUES (?, ?, NULL)', roomId, sane(roomName, 70) || 'Aventura');
      this.ctx.storage.sql.exec('INSERT INTO members (id, name, role, token_hash, character, x, y) VALUES (?, ?, ?, ?, NULL, ?, ?)', memberId, sane(masterName, 32) || 'Mestre', 'mestre', tokenHash, 50, 48);
      this.addChat(memberId, 'Sistema', 'system', 'A mesa foi criada. Que os dados contem boas histórias!');
      return { memberId };
    });
  }
  private async invitePermissions(secret: string): Promise<InviteError | null> {
    const member = await this.memberByToken(secret);
    if (!member) return { status: 401, message: 'Sessão inválida ou expirada.' };
    if (member.role !== 'mestre') return { status: 403, message: 'Apenas o mestre gerencia convites.' };
    return null;
  }
  async issueInvite(secret: string): Promise<NewInvite | InviteError> {
    const permission = await this.invitePermissions(secret);
    if (permission) return permission;
    const inviteToken = token();
    const inviteHash = await hash(inviteToken);
    return this.ctx.storage.transactionSync((): NewInvite | InviteError => {
      const now = Date.now();
      const recent = this.ctx.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM room_invites WHERE created_at > ?', now - 60_000).one().count;
      if (recent >= INVITE_ISSUE_PER_MINUTE) return { status: 429, message: 'Aguarde antes de emitir mais convites.' };
      const active = this.ctx.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM room_invites WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ?', now).one().count;
      if (active >= INVITE_ACTIVE_MAX) return { status: 409, message: 'Limite de convites ativos atingido.' };
      const inviteId = crypto.randomUUID(), expiresAt = now + INVITE_LIFETIME;
      this.ctx.storage.sql.exec('INSERT INTO room_invites(id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)', inviteId, inviteHash, now, expiresAt);
      this.ctx.storage.sql.exec(
        'DELETE FROM room_invites WHERE id IN (SELECT id FROM room_invites WHERE used_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at <= ? ORDER BY created_at ASC, rowid ASC LIMIT MAX(0, (SELECT COUNT(*) FROM room_invites) - ?))',
        now, INVITE_HISTORY_MAX,
      );
      return { inviteId, inviteToken, expiresAt };
    });
  }
  async listInvites(secret: string): Promise<PublicInvite[] | InviteError> {
    const permission = await this.invitePermissions(secret);
    if (permission) return permission;
    const now = Date.now();
    return this.ctx.storage.sql.exec<InviteRow>(
      'SELECT id, created_at, expires_at, used_at, revoked_at FROM room_invites ORDER BY created_at DESC, rowid DESC',
    ).toArray().map(row => ({ inviteId: row.id, createdAt: row.created_at, expiresAt: row.expires_at, status: inviteStatus(row, now) }));
  }
  async revokeInvite(secret: string, inviteId: string): Promise<InviteError | null> {
    const permission = await this.invitePermissions(secret);
    if (permission) return permission;
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<InviteRow>('SELECT id, created_at, expires_at, used_at, revoked_at FROM room_invites WHERE id = ?', inviteId).toArray()[0];
      if (!row) return { status: 404, message: 'Convite não encontrado.' };
      const now = Date.now();
      if (row.revoked_at !== null) return null;
      if (!activeInvite(row, now)) return { status: 409, message: 'O convite já foi usado ou expirou.' };
      this.ctx.storage.sql.exec('UPDATE room_invites SET revoked_at = ? WHERE id = ?', now, inviteId);
      return null;
    });
  }
  async join(name: string, secret: string, inviteToken: string): Promise<JoinResult> {
    if (!SECRET_FORMAT.test(inviteToken)) return { memberId: '', error: 'Convite inválido ou indisponível.', status: 403 };
    const [tokenHash, inviteHash] = await Promise.all([hash(secret), hash(inviteToken)]);
    const joined = this.ctx.storage.transactionSync((): JoinResult => {
      if (!this.room()) return { memberId: '', error: 'Sala não encontrada.', status: 404 };
      if (!this.joinOpen()) return { memberId: '', error: 'O mestre fechou a entrada da mesa.', status: 403 };
      const invite = this.ctx.storage.sql.exec<InviteRow>(
        'SELECT id, created_at, expires_at, used_at, revoked_at FROM room_invites WHERE token_hash = ?', inviteHash,
      ).toArray()[0];
      const now = Date.now();
      if (!invite || !activeInvite(invite, now)) return { memberId: '', error: 'Convite inválido ou indisponível.', status: 403 };
      const count = this.ctx.storage.sql.exec<{ total: number }>(`SELECT COUNT(*) as total FROM members WHERE role = 'jogador' AND ${ACTIVE_MEMBERS}`).one().total;
      if (count >= 8) return { memberId: '', error: 'Mesa cheia: limite de 8 jogadores.', status: 409 };
      const memberId = crypto.randomUUID();
      const pos = count + 1;
      const displayName = sane(name, 32) || 'Aventureiro';
      this.ctx.storage.sql.exec('INSERT INTO members VALUES (?, ?, ?, ?, NULL, ?, ?)', memberId, displayName, 'jogador', tokenHash, 20 + (pos % 5) * 14, 55 + Math.floor(pos / 5) * 15);
      this.ctx.storage.sql.exec('UPDATE room_invites SET used_at = ? WHERE id = ?', now, invite.id);
      this.addChat(memberId, 'Sistema', 'system', `${displayName} entrou na aventura.`);
      return { memberId };
    });
    if (joined.memberId) this.pushStates();
    return joined;
  }
  async whoAmI(secret: string): Promise<{ id: string; role: Role } | null> {
    const m = await this.memberByToken(secret);
    return m ? { id: m.id, role: m.role } : null;
  }
  async snapshot(secret: string): Promise<RoomView | null> {
    const m = await this.memberByToken(secret);
    return m ? this.publicState(m.id) : null;
  }
  private mediaUploadPermission(member: MemberRow | undefined, kind: Kind): 200 | 403 | 409 {
    if (!member || (kind === 'map' && member.role !== 'mestre')) return 403;
    const total = this.ctx.storage.sql.exec<{ total: number }>('SELECT COUNT(*) as total FROM media').one().total;
    const owned = this.ctx.storage.sql.exec<{ total: number }>('SELECT COUNT(*) as total FROM media WHERE owner_id = ? AND kind = ?', member.id, kind).one().total;
    return total >= 84 || owned >= uploadQuota[kind] ? 409 : 200;
  }
  async canUploadMedia(secret: string, kind: Kind): Promise<200 | 403 | 409> {
    return this.mediaUploadPermission(await this.memberByToken(secret), kind);
  }
  async registerMedia(secret: string, id: string, kind: Kind): Promise<200 | 403 | 409> {
    const member = await this.memberByToken(secret);
    const permission = this.mediaUploadPermission(member, kind);
    if (permission !== 200 || !member) return permission;
    this.ctx.storage.sql.exec('INSERT INTO media VALUES (?, ?, ?)', id, kind, member.id);
    return 200;
  }
  async authorizedMedia(secret: string, id: string): Promise<boolean> {
    const member = await this.memberByToken(secret);
    const row = this.mediaRow(id);
    if (!member || !row) return false;
    if (row.kind === 'map') return member.role === 'mestre' || this.room()?.map_id === id;
    return row.owner_id === member.id || this.ctx.storage.sql.exec<{ id: string }>(
      `SELECT id FROM members WHERE ${ACTIVE_MEMBERS} AND json_extract(character, '$.photoId') = ? LIMIT 1`, id,
    ).toArray().length > 0;
  }
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return err('Upgrade WebSocket esperado.', 426);
    const secret = request.headers.get('X-Arcane-Token') ?? '';
    const member = await this.memberByToken(secret);
    if (!member) return err('Sessão inválida.', 401);
    const peers = this.ctx.getWebSockets().filter(ws =>
      ws.readyState === 1 && (ws.deserializeAttachment() as WsAttachment | null)?.memberId === member.id);
    if (peers.length >= MAX_RECIPIENT_SOCKETS) return err('Limite de conexões simultâneas desta sessão.', 429);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ memberId: member.id } satisfies WsAttachment);
    // Broadcast once, including the new connection's personalized snapshot.
    this.pushStates();
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'arcane-v1' } });
  }
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as WsAttachment | null;
    const m = attachment?.memberId && this.memberById(attachment.memberId);
    if (!m) {
      try { ws.close(4003, 'Sessão encerrada.'); } catch { /* Already closed. */ }
      return;
    }
    if (typeof message !== 'string') { ws.close(1003, 'Envie apenas texto.'); return; }
    if (message.length > 5000 || new TextEncoder().encode(message).byteLength > 8192) {
      ws.close(1009, 'Mensagem maior que o limite.'); return;
    }
    const rate = this.allowWs(m.id);
    if (rate !== 'allow') {
      if (rate === 'warn') ws.send(JSON.stringify({ type: 'error', code: 'RATE_LIMITED', error: 'Espere alguns segundos antes de enviar outra ação.' }));
      return;
    }
    let decoded: unknown;
    try { decoded = JSON.parse(message); } catch { return; }
    if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) return;
    const payload = decoded as Record<string, unknown>;
    switch (payload.type) {
      case 'setJoinOpen': {
        if (m.role !== 'mestre' || typeof payload.open !== 'boolean' || payload.open === this.joinOpen()) return;
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec('INSERT INTO room_controls(id,join_open) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET join_open=excluded.join_open', payload.open ? 1 : 0);
          this.addChat(m.id, 'Sistema', 'system', payload.open ? 'O mestre abriu a entrada da mesa.' : 'O mestre fechou a entrada da mesa.');
        });
        break;
      }
      case 'kick': {
        if (m.role !== 'mestre' || typeof payload.targetId !== 'string' || !UUID.test(payload.targetId)) return;
        const target = this.memberById(payload.targetId);
        if (!target || target.role !== 'jogador') return;
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec('INSERT INTO revoked_members(member_id,revoked_at) VALUES (?,?)', target.id, Date.now());
          this.addChat(m.id, 'Sistema', 'system', `${target.name} foi removido da mesa pelo mestre.`);
        });
        this.wsLimits.delete(target.id);
        for (const peer of this.ctx.getWebSockets()) {
          if ((peer.deserializeAttachment() as WsAttachment | null)?.memberId === target.id) {
            try { peer.close(4003, 'Sessão encerrada pelo mestre.'); } catch { /* Already closed. */ }
          }
        }
        break;
      }
      case 'chat': {
        const msg = sane(payload.text, 600);
        if (!msg) return;
        this.addChat(m.id, m.character ? (JSON.parse(m.character) as Character).name : m.name, 'chat', msg);
        break;
      }
      case 'roll': {
        const faces = payload.faces;
        if (typeof faces !== 'number' || ![4, 6, 8, 10, 12, 20, 100].includes(faces)) return;
        const bytes = new Uint32Array(1);
        const ceiling = Math.floor(2 ** 32 / faces) * faces;
        do { crypto.getRandomValues(bytes); } while (bytes[0] >= ceiling);
        const outcome = (bytes[0] % faces) + 1;
        this.addChat(m.id, m.character ? (JSON.parse(m.character) as Character).name : m.name, 'roll', `🎲 d${faces}: ${outcome}`);
        break;
      }
      case 'character': {
        const c = normalizeCharacter(payload.character);
        if (!c) return;
        if (c.photoId) {
          const media = this.mediaRow(c.photoId);
          if (!media || media.kind !== 'portrait' || media.owner_id !== m.id) return;
        }
        this.ctx.storage.sql.exec('UPDATE members SET character = ? WHERE id = ?', JSON.stringify(c), m.id);
        break;
      }
      case 'move': {
        const target = sane(payload.targetId, 36) || m.id;
        if (target !== m.id && m.role !== 'mestre') return;
        if (!this.memberById(target)) return;
        const x = payload.x, y = payload.y;
        if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return;
        this.ctx.storage.sql.exec('UPDATE members SET x = ?, y = ? WHERE id = ?', Math.max(4, Math.min(96, x)), Math.max(5, Math.min(95, y)), target);
        break;
      }
      case 'map': {
        if (m.role !== 'mestre') return;
        const id = payload.mediaId;
        if (id !== null) {
          if (typeof id !== 'string' || !UUID.test(id)) return;
          const media = this.mediaRow(id);
          if (!media || media.kind !== 'map' || media.owner_id !== m.id) return;
        }
        if (this.room()?.map_id === id) return;
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec('UPDATE room SET map_id = ?', id);
          this.addChat(m.id, 'Sistema', 'system', id === null ? 'O mestre recolheu o mapa.' : 'O mestre revelou um novo mapa.');
        });
        break;
      }
      default: return;
    }
    this.pushStates();
  }
  webSocketClose(ws: WebSocket): void { this.pushStates(ws); }
  webSocketError(ws: WebSocket): void { this.pushStates(ws); }
}

const parseSecret = (request: Request) => {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('Authorization') ?? '');
  return match?.[1] ?? '';
};
const baseHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Cache-Control': 'no-store',
};

async function allowIngress(env: Env, request: Request, kind: 'create' | 'join' | 'upload'): Promise<boolean> {
  // Cloudflare populates this header at the edge; we don't retain the raw address.
  // Local Miniflare requests may not provide it.
  const address = request.headers.get('CF-Connecting-IP');
  if (!address) return true;
  const key = await hash('arcane-ingress:' + kind + ':' + address);
  return env.ROOMS.getByName('ingress:' + key).allowIngress(60_000, kind === 'create' ? 10 : kind === 'upload' ? 15 : 30);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return err('Rota não encontrada.', 404);
    if (request.method === 'OPTIONS') return err('Método indisponível.', 405);
    // Evita acesso cross-origin e upgrades iniciados por outros sites.
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return err('Origem não permitida.', 403);
    try {
      if (url.pathname === '/api/health' && request.method === 'GET') return json({ ok: true, project: 'arcane-table', version: '0.3.0', mediaEnabled: !!env.MEDIA });
      if (url.pathname === '/api/rooms' && request.method === 'POST') {
        if (!env.BETA_CODE) return err('Criação de mesas indisponível.', 503);
        if (!await allowIngress(env, request, 'create')) return err('Aguarde antes de criar outra mesa.', 429);
        const data = await readJson(request);
        if (!await betaMatches(env.BETA_CODE, data.betaCode)) return err('Código da beta ausente ou inválido.', 403);
        const name = sane(data.name, 70), host = sane(data.host, 32);
        if (!name || !host) return err('Preencha o nome da sala e do mestre.');
        const id = code(), secret = token();
        const created = await env.ROOMS.getByName(id).initialize(id, name, host, secret);
        if (!created) return err('Falha ao criar sala. Tente novamente.', 409);
        return json({ roomId: id, token: secret, memberId: created.memberId }, 201);
      }
      const parts = /^\/api\/rooms\/([A-Fa-f0-9]{14})(?:\/(join|state|ws|media|invites)(?:\/([a-f0-9-]{36}))?)?$/.exec(url.pathname);
      if (!parts) return err('Rota não encontrada.', 404);
      const roomId = parts[1].toUpperCase(), action = parts[2] || '', resourceId = parts[3] || '';
      if (resourceId && (!['media', 'invites'].includes(action) || !UUID.test(resourceId))) return err('Rota não encontrada.', 404);
      const stub = env.ROOMS.getByName(roomId);
      if (action === 'join' && request.method === 'POST') {
        if (!await allowIngress(env, request, 'join')) return err('Aguarde antes de tentar entrar novamente.', 429);
        const data = await readJson(request);
        const player = sane(data.name, 32);
        if (!player) return err('Informe seu nome.');
        const inviteToken = data.inviteToken;
        if (typeof inviteToken !== 'string' || !SECRET_FORMAT.test(inviteToken)) return err('Convite inválido ou indisponível.', 403);
        const secret = token(), joined = await stub.join(player, secret, inviteToken);
        if (joined.error) return err(joined.error, joined.status ?? 404);
        return json({ roomId, token: secret, memberId: joined.memberId }, 201);
      }
      if (action === 'ws' && request.method === 'GET') {
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return err('WebSocket necessário.', 426);
        const protocols = (request.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map(x => x.trim());
        const auth = protocols.find(x => /^auth\.[a-f0-9]{64}$/.test(x));
        if (!protocols.includes('arcane-v1') || !auth) return err('Protocolo inválido.', 401);
        const headers = new Headers({ Upgrade: 'websocket', 'X-Arcane-Token': auth.slice(5) });
        return stub.fetch(new Request(`https://room.internal/ws`, { headers }));
      }
      const secret = parseSecret(request);
      if (!secret) return err('Acesso não autorizado.', 401);
      if (action === 'invites') {
        if (!resourceId && request.method === 'POST') {
          const issued = await stub.issueInvite(secret);
          return 'status' in issued ? err(issued.message, issued.status) : json(issued, 201);
        }
        if (!resourceId && request.method === 'GET') {
          const invites = await stub.listInvites(secret);
          return Array.isArray(invites) ? json({ invites }) : err(invites.message, invites.status);
        }
        if (resourceId && request.method === 'DELETE') {
          const failure = await stub.revokeInvite(secret, resourceId);
          return failure ? err(failure.message, failure.status) : new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
        }
        return err('Método indisponível.', 405);
      }
      if (action === 'state' && request.method === 'GET') {
        const state = await stub.snapshot(secret);
        return state ? json({ state }) : err('Sessão inválida ou expirada.', 401);
      }
      if (action === 'media' && !resourceId && request.method === 'POST') {
        if (!env.MEDIA) return err('Uploads indisponíveis nesta beta.', 503);
        const kind = url.searchParams.get('kind');
        if (kind !== 'portrait' && kind !== 'map') return err('Tipo inválido.');
        if (!await allowIngress(env, request, 'upload')) return err('Limite de uploads temporário.', 429);
        const permission = await stub.canUploadMedia(secret, kind);
        if (permission !== 200) return err(permission === 409 ? 'Limite de imagens da mesa ou sessão atingido.' : 'Sem permissão.', permission);
        const mime = (request.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
        if (!IMAGE_TYPES.has(mime)) return err('Imagem inválida; use JPG, PNG ou WebP.', 415);
        const max = kind === 'map' ? 10_000_000 : 5_000_000;
        const bytes = await readBounded(request, max);
        if (!safeImage(bytes, mime)) return err('Imagem inválida; use JPG, PNG ou WebP.');
        const id = crypto.randomUUID();
        const key = `${roomId}/${id}`;
        await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: mime } });
        const accepted = await stub.registerMedia(secret, id, kind);
        if (accepted !== 200) {
          await env.MEDIA.delete(key);
          return err(accepted === 409 ? 'Limite de imagens da mesa ou sessão atingido.' : 'Sem permissão.', accepted);
        }
        return json({ mediaId: id }, 201);
      }
      if (action === 'media' && resourceId && request.method === 'GET') {
        if (!env.MEDIA) return err('Imagens indisponíveis nesta beta.', 503);
        const valid = await stub.authorizedMedia(secret, resourceId);
        if (!valid) return err('Imagem não encontrada ou sem permissão.', 404);
        const object = await env.MEDIA.get(`${roomId}/${resourceId}`);
        if (!object) return err('Imagem não encontrada.', 404);
        return new Response(object.body, {
          headers: { ...baseHeaders, 'Content-Type': object.httpMetadata?.contentType ?? 'application/octet-stream' },
        });
      }
      return err('Rota não encontrada.', 404);
    } catch (e) {
      if (e instanceof BodyError) return err(e.message, e.status);
      console.error(JSON.stringify({ event: 'arcane_request_failed', method: request.method, kind: e instanceof Error ? e.name : 'Unknown' }));
      return err('Erro interno. Tente novamente.', 500);
    }
  },
} satisfies ExportedHandler<Env>;
