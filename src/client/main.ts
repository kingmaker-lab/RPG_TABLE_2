import './styles.css';

type Role = 'mestre' | 'jogador';
type Character = {
  name: string; ancestry: string; className: string; level: number;
  hp: number; maxHp: number; ac: number; story: string; photoId: string | null;
  attributes: { str:number; dex:number; con:number; int:number; wis:number; cha:number };
};
type Member = { id: string; name: string; role: Role; character: Character | null; x: number; y: number; online: boolean };
type Chat = { id: string; memberId: string; sender: string; kind: 'chat'|'roll'|'system'; text: string; createdAt: number };
type RoomState = { id: string; name: string; mapId: string | null; joinOpen?: boolean; me: string; members: Member[]; chat: Chat[] };
type ServerFrame = { type: 'snapshot'; state: RoomState } | { type: 'error'; code?: string; error: string };
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const message = (target: string, text: string) => { $(target).textContent = text; };
const sessionKey = (id: string) => `arcane-v02:${id}`;
let roomId = '';
let secret = '';
let state: RoomState | null = null;
let ws: WebSocket | null = null;
let mediaEnabled = false;
let generatingInvite = false;
type InviteStatus = 'active' | 'used' | 'revoked' | 'expired';
type Invite = { inviteId: string; expiresAt: number; createdAt: number; status: InviteStatus };
const inviteStatusLabel: Record<InviteStatus, string> = { active: 'Ativo', used: 'Usado', revoked: 'Revogado', expired: 'Expirado' };
let inviteRequest = 0;
let inviteRoster = '';
let shownInvite = '';
let inviteExpiryTimer: number | undefined;
let portraitFile: File | null = null;
const invitePattern = /^[a-f0-9]{64}$/;
function inviteFromUrl(url = new URL(location.href)): string | null {
  const values = new URLSearchParams(url.hash.slice(1)).getAll('invite');
  return values.length === 1 && invitePattern.test(values[0]) ? values[0] : null;
}
let removePortrait = false;
let savingSheet: { character: Character; timer: number } | null = null;
let sheetGeneration = 0;
class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
const mediaCache = new Map<string, Promise<string>>();
let reconnectTimer: number | undefined;
let closedByUser = false;
const requireMe = () => state?.members.find(x => x.id === state?.me) || null;
const isMaster = () => requireMe()?.role === 'mestre';

function setConnection(text: string, ok: boolean) {
  const node = $('conn-status');
  node.textContent = `● ${text}`;
  node.className = `badge ${ok ? 'connected' : 'disconnected'}`;
}
async function api<T>(path: string, opts: RequestInit = {}, authorized = true): Promise<T> {
  const headers = new Headers(opts.headers);
  if (authorized && secret) headers.set('Authorization', `Bearer ${secret}`);
  const response = await fetch(path, { ...opts, headers, cache: 'no-store' });
  const body = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) throw new ApiError(body.error || `HTTP ${response.status}`, response.status);
  return body as T;
}
const jsonBody = (value: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
function showWelcome(join: string | null) {
  $('welcome').hidden = false;
  $('game').hidden = true;
  $('create-panel').hidden = !!join;
  $('join-panel').hidden = !join;
  if (join) {
    const hasInvite = !!inviteFromUrl();
    message('invite-description', hasInvite
      ? `Convite individual para a sala ${join}. Escolha um nome; o link só pode ser usado uma vez.`
      : `A sala ${join} exige um link de convite individual. Peça um novo link ao mestre.`);
    const button = $<HTMLFormElement>('join-form').querySelector<HTMLButtonElement>('button[type=submit]');
    if (button) button.disabled = !hasInvite;
  }
}
function navigateToRoom(id: string) {
  const link = new URL(location.href);
  link.searchParams.set('room', id);
  link.hash = '';
  history.replaceState(null, '', link);
}
function persist(id: string, auth: string) { localStorage.setItem(sessionKey(id), auth); }
async function enter(id: string, auth: string) {
  clearTimeout(reconnectTimer);
  if (ws) { const previous = ws; ws = null; previous.close(); }
  roomId = id;
  secret = auth;
  state = null;
  clearInviteDisplay();
  for (const value of mediaCache.values()) value.then(url => URL.revokeObjectURL(url)).catch(() => {});
  mediaCache.clear();
  for (const value of proposed.values()) clearTimeout(value.timer);
  proposed.clear();
  for (const token of tokens.values()) token.remove();
  tokens.clear();
  drag = null;
  selected = '';
  placementMode(false);
  delete $('board-map').dataset.id;
  try {
    const data = await api<{state: RoomState}>(`/api/rooms/${roomId}/state`);
    state = data.state;
    navigateToRoom(id);
    $('welcome').hidden = true;
    $('game').hidden = false;
    render();
    closedByUser = false;
    connect();
  } catch (e) {
    if (e instanceof ApiError && [401,403,404].includes(e.status)) localStorage.removeItem(sessionKey(id));
    secret = '';
    setConnection('Sem sessão', false);
    showWelcome(id);
    message('welcome-error', errorText(e));
  }
}
function errorText(e: unknown) { return e instanceof Error ? e.message : 'Falha desconhecida.'; }
async function createRoom(ev: Event) {
  ev.preventDefault(); message('welcome-error', '');
  const button = $<HTMLButtonElement>('create-form').querySelector('button')!;
  button.disabled = true;
  try {
    const name = input('room-name').value.trim(), host = input('host-name').value.trim();
    const betaCode = optional<HTMLInputElement>('beta-code')?.value.trim();
    const d = await api<{ roomId: string; token: string }>('/api/rooms', jsonBody({ name, host, ...(betaCode ? { betaCode } : {}) }), false);
    persist(d.roomId, d.token);
    await enter(d.roomId, d.token);
  } catch(e) { message('welcome-error', errorText(e)); }
  finally { button.disabled = false; }
}
async function joinRoom(ev: Event) {
  ev.preventDefault(); message('welcome-error', '');
  const url = new URL(location.href);
  const code = url.searchParams.get('room')?.toUpperCase() || '';
  if (!/^[A-F0-9]{14}$/.test(code)) { message('welcome-error', 'Código de sala inválido.'); return; }
  const inviteToken = inviteFromUrl(url);
  if (!inviteToken) { message('welcome-error', 'Peça um link de convite individual ao mestre.'); return; }
  const button = $<HTMLButtonElement>('join-form').querySelector('button')!;
  button.disabled = true;
  try {
    const d = await api<{roomId: string; token: string}>(`/api/rooms/${code}/join`, jsonBody({ name: input('player-name').value, inviteToken }), false);
    persist(d.roomId, d.token);
    navigateToRoom(d.roomId);
    await enter(d.roomId, d.token);
  } catch(e) { message('welcome-error', errorText(e)); }
  finally { button.disabled = !inviteFromUrl(); }
}
function connect() {
  if (!roomId || !secret) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(reconnectTimer);
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${scheme}//${location.host}/api/rooms/${roomId}/ws`, ['arcane-v1', `auth.${secret}`]);
  ws = socket;
  setConnection('Conectando...', false);
  socket.onopen = () => { if (ws === socket) setConnection('Ao vivo', true); };
  socket.onmessage = (event: MessageEvent<string>) => {
    if (ws !== socket) return;
    try {
      const frame = JSON.parse(event.data) as ServerFrame;
      if (frame.type === 'snapshot') {
        state = frame.state;
        render();
        if (savingSheet && matchesCharacter(requireMe()?.character, savingSheet.character)) {
          resolveSheet();
          $<HTMLDialogElement>('character-dialog').close();
          message('board-message', 'Ficha salva na mesa.');
        }
      }
      if (frame.type === 'error') {
        if (savingSheet) resolveSheet(frame.error);
        message('board-message', frame.error);
      }
    } catch { /* ignore malformed frames */ }
  };
  socket.onclose = (event: CloseEvent) => {
    if (ws !== socket) return;
    ws = null;
    if (savingSheet) resolveSheet('A conexão caiu. Aguardando reconexão para salvar.');
    if (event.code === 4003) {
      closedByUser = true;
      localStorage.removeItem(sessionKey(roomId));
      secret = '';
      state = null;
      clearInviteDisplay();
      const dialog = $<HTMLDialogElement>('character-dialog');
      if (dialog.open) dialog.close();
      setConnection('Sessão encerrada', false);
      showWelcome(roomId);
      message('welcome-error', 'Sua participação foi encerrada pelo mestre.');
      return;
    }
    if (!closedByUser) {
      setConnection('Reconectando', false);
      reconnectTimer = window.setTimeout(connect, 2200);
    }
  };
  socket.onerror = () => { if (ws === socket) setConnection('Falha de conexão', false); };
}
function send(payload: unknown): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    setConnection('Sem conexão', false);
    return false;
  }
  try { ws.send(JSON.stringify(payload)); return true; }
  catch { setConnection('Sem conexão', false); return false; }
}
function element<K extends keyof HTMLElementTagNameMap>(tag: K, css = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (css) node.className = css;
  if (text) node.textContent = text;
  return node;
}
function render() {
  if (!state) return;
  message('game-title', state.name);
  message('role-label', isMaster() ? '👑 PAINEL DO MESTRE' : '⚔ JOGADOR DA CAMPANHA');
  message('room-code', `Sala ${state.id}`);
  message('player-count', `${state.members.length}/9`);
  refreshMediaControls();
  const clear = optional<HTMLButtonElement>('board-clear-map');
  if (clear) clear.hidden = !isMaster() || !state.mapId;
  const lock = optional<HTMLButtonElement>('join-lock');
  const locked = state.joinOpen === false;
  if (lock) {
    lock.hidden = !isMaster();
    lock.setAttribute('aria-pressed', String(locked));
    lock.textContent = locked ? 'Abrir entrada' : 'Fechar entrada';
  }
  const inviteState = optional('invite-state');
  if (inviteState) inviteState.textContent = locked ? 'Entrada fechada' : 'Entrada por convite';
  refreshInviteControls();
  if (isMaster()) {
    const roster = state.id + ':' + state.members.map(member => member.id).sort().join(',');
    if (roster !== inviteRoster) { inviteRoster = roster; void loadInvites(); }
  }
  renderPlayers();
  renderMap();
  renderChat();
}
async function mediaUrl(id: string): Promise<string> {
  let task = mediaCache.get(id);
  if (!task) {
    task = (async () => {
      const response = await fetch(`/api/rooms/${roomId}/media/${id}`, { headers: { Authorization: `Bearer ${secret}` }, cache: 'no-store' });
      if (!response.ok) throw new Error('Não foi possível abrir a imagem.');
      return URL.createObjectURL(await response.blob());
    })();
    task.catch(() => mediaCache.delete(id));
    mediaCache.set(id, task);
  }
  return task;
}
function attachPicture(target: HTMLElement, id: string) {
  const image = element('img');
  image.alt = '';
  image.draggable = false;
  target.appendChild(image);
  mediaUrl(id).then(src => { if (image.isConnected) image.src = src; }).catch(() => image.remove());
}
function renderPlayers() {
  if (!state) return;
  const host = $('players');
  const prior = document.activeElement instanceof HTMLElement && host.contains(document.activeElement) ? document.activeElement.dataset.kick : undefined;
  host.replaceChildren();
  for (const member of state.members) {
    const card = element('div', 'player');
    const avatar = element('span', 'player-avatar', mediaEnabled && member.character?.photoId ? '' : '✦');
    if (mediaEnabled && member.character?.photoId) attachPicture(avatar, member.character.photoId);
    const details = element('div','player-info');
    const name = element('strong','', member.character?.name || member.name);
    const descr = element('small','', `${member.role === 'mestre' ? '👑 Mestre' : 'Jogador'} · ${member.character?.className || 'Sem ficha'}${member.online ? ' · ● online' : ''}`);
    details.appendChild(name); details.appendChild(descr);
    if (member.character) details.appendChild(element('small', 'player-health', `Nív. ${member.character.level} · PV ${member.character.hp}/${member.character.maxHp} · CA ${member.character.ac}`));
    card.appendChild(avatar); card.appendChild(details);
    if (isMaster() && member.role === 'jogador') {
      const kick = element('button', 'player-kick', 'Remover');
      kick.type = 'button';
      kick.dataset.kick = member.id;
      kick.setAttribute('aria-label', `Remover ${nameOf(member)} da mesa`);
      kick.addEventListener('click', () => {
        if (window.confirm(`Remover ${nameOf(member)} da mesa? Com a entrada aberta, a pessoa poderá entrar novamente.`) && !send({ type: 'kick', targetId: member.id })) {
          message('board-message', 'Sem conexão para remover o participante.');
        }
      });
      card.appendChild(kick);
    }
    host.appendChild(card);
  }
  if (prior) [...host.querySelectorAll<HTMLButtonElement>('[data-kick]')].find(btn => btn.dataset.kick === prior)?.focus({ preventScroll: true });
}
type Position = { x: number; y: number };
type Direction = 'up' | 'down' | 'left' | 'right';
const offsets: Record<Direction, [number, number]> = { up: [0,-1], down: [0,1], left: [-1,0], right: [1,0] };
const arrows: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
const tokens = new Map<string, HTMLDivElement>();
const proposed = new Map<string, { pos: Position; timer: number }>();
let selected = '';
let placing = false;
let drag: { id: string; pointer: number; x: number; y: number; moved: boolean } | null = null;
const master = () => isMaster() === true;
const movable = (member: Member) => member.id === state?.me || master();
const bound = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
const clampPosition = ({x,y}: Position) => ({ x: bound(x, 4, 96), y: bound(y, 5, 95) });
const visiblePosition = (member: Member) => proposed.get(member.id)?.pos || member;
const nameOf = (member: Member) => member.character?.name || member.name;
const optional = <T = HTMLElement>(id: string) => document.getElementById(id) as T | null;

function boardPos(clientX: number, clientY: number): Position {
  const rect = $('board').getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: 50, y: 50 };
  return clampPosition({ x: (clientX - rect.left) / rect.width * 100, y: (clientY - rect.top) / rect.height * 100 });
}
function setTokenPos(token: HTMLElement, p: Position) {
  token.style.left = `${p.x}%`; token.style.top = `${p.y}%`;
}
function chooseToken(id: string) {
  const member = state?.members.find(x => x.id === id);
  if (!member || !movable(member)) return;
  selected = id;
  refreshControls();
}
function placementMode(on: boolean) {
  placing = on;
  $('board').classList.toggle('is-placing', on);
  optional('board-move-mode')?.setAttribute('aria-pressed', String(on));
}
function refreshControls() {
  if (!state) return;
  const candidates = state.members.filter(movable);
  if (!candidates.some(m => m.id === selected)) selected = candidates.find(m => m.id === state?.me)?.id || candidates[0]?.id || '';
  const select = optional<HTMLSelectElement>('move-target');
  if (select) {
    const config = JSON.stringify(candidates.map(m => [m.id, nameOf(m)]));
    if (select.dataset.config !== config) {
      select.replaceChildren(...candidates.map(m => {
        const opt = element('option', '', nameOf(m));
        opt.value = m.id;
        return opt;
      }));
      select.dataset.config = config;
    }
    select.disabled = !candidates.length;
    select.value = selected;
  }
  for (const [id, token] of tokens) token.classList.toggle('is-selected', id === selected);
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-move]')) btn.disabled = !selected;
  const mode = optional<HTMLButtonElement>('board-move-mode');
  if (mode) mode.disabled = !selected;
  if (!selected && placing) placementMode(false);
}
function requestMove(id: string, pos: Position) {
  const m = state?.members.find(member => member.id === id);
  if (!m || !movable(m)) return;
  const next = clampPosition(pos);
  if (!send({ type: 'move', targetId: id, ...next })) {
    message('board-message', 'Sem conexão. O token não foi movido.');
    const token = tokens.get(id);
    if (token) setTokenPos(token, visiblePosition(m));
    return;
  }
  clearTimeout(proposed.get(id)?.timer);
  proposed.set(id, { pos: next, timer: window.setTimeout(() => {
    proposed.delete(id);
    renderMap();
  }, 1500) });
  const token = tokens.get(id);
  if (token) setTokenPos(token, next);
  message('board-message', `${nameOf(m)}: posição ${Math.round(next.x)}, ${Math.round(next.y)}.`);
}
function nudge(id: string, direction: Direction, coarse = false) {
  const m = state?.members.find(member => member.id === id);
  if (!m || !movable(m)) return;
  const [dx, dy] = offsets[direction];
  const p = visiblePosition(m);
  const step = coarse ? 10 : 3;
  requestMove(id, { x: p.x + dx * step, y: p.y + dy * step });
}
function tokenFor(member: Member) {
  const wrapper = element('div', 'token');
  const avatar = element('span', 'token-avatar', '✦');
  const label = element('label', 'token-name');
  avatar.setAttribute('aria-hidden', 'true');
  label.setAttribute('aria-hidden', 'true');
  wrapper.appendChild(avatar); wrapper.appendChild(label);
  wrapper.dataset.member = member.id;
  const id = member.id;
  wrapper.addEventListener('click', event => { event.stopPropagation(); chooseToken(id); });
  wrapper.addEventListener('keydown', event => {
    if (event.key in arrows) {
      const m = state?.members.find(entry => entry.id === id);
      if (!m || !movable(m)) return;
      event.preventDefault();
      if (!event.repeat) { chooseToken(id); nudge(id, arrows[event.key], event.shiftKey); }
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault(); chooseToken(id);
    }
  });
  wrapper.addEventListener('pointerdown', event => {
    const m = state?.members.find(entry => entry.id === id);
    if (!m || !movable(m) || event.button !== 0 || drag) return;
    chooseToken(id);
    drag = { id, pointer: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
    wrapper.setPointerCapture(event.pointerId);
  });
  wrapper.addEventListener('pointermove', event => {
    if (!drag || drag.id !== id || drag.pointer !== event.pointerId) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
    drag.moved = true;
    wrapper.classList.add('dragging');
    setTokenPos(wrapper, boardPos(event.clientX, event.clientY));
  });
  function end(event: PointerEvent, commit: boolean) {
    if (!drag || drag.id !== id || drag.pointer !== event.pointerId) return;
    const moved = drag.moved;
    drag = null;
    wrapper.classList.remove('dragging');
    if (commit && moved) requestMove(id, boardPos(event.clientX, event.clientY));
    else renderMap();
  }
  wrapper.addEventListener('pointerup', event => end(event, true));
  wrapper.addEventListener('pointercancel', event => end(event, false));
  wrapper.addEventListener('lostpointercapture', event => end(event, false));
  return wrapper;
}
function renderMap() {
  if (!state) return;
  const currentMap = mediaEnabled ? state.mapId : null;
  const map = $<HTMLImageElement>('board-map');
  if (map.dataset.id !== (currentMap || '')) {
    map.dataset.id = currentMap || '';
    map.hidden = true;
    map.removeAttribute('src');
    $('board-empty').hidden = false;
    if (currentMap) mediaUrl(currentMap).then(src => {
      if (map.dataset.id !== currentMap) return;
      map.src = src;
      map.hidden = false;
      $('board-empty').hidden = true;
    }).catch(() => {
      if (map.dataset.id === currentMap) message('board-message', 'Não foi possível abrir o mapa. Os tokens continuam disponíveis.');
    });
  }
  const layer = $('token-layer');
  for (const [id, token] of tokens) {
    if (state.members.some(m => m.id === id)) continue;
    if (drag?.id === id) drag = null;
    token.remove(); tokens.delete(id);
    clearTimeout(proposed.get(id)?.timer); proposed.delete(id);
  }
  for (const m of state.members) {
    let wrapper = tokens.get(m.id);
    if (!wrapper) {
      wrapper = tokenFor(m);
      tokens.set(m.id, wrapper);
      layer.appendChild(wrapper);
    }
    const canMove = movable(m);
    wrapper.classList.toggle('mine', m.id === state.me);
    wrapper.classList.toggle('master', m.role === 'mestre');
    wrapper.classList.toggle('movable', canMove);
    wrapper.setAttribute('role', canMove ? 'button' : 'img');
    wrapper.tabIndex = canMove ? 0 : -1;
    wrapper.setAttribute('aria-label', canMove ? `Mover token de ${nameOf(m)}. Use as setas.` : `Token de ${nameOf(m)}`);
    wrapper.title = nameOf(m);
    wrapper.querySelector('label')!.textContent = nameOf(m);
    const avatar = wrapper.querySelector<HTMLElement>('.token-avatar')!;
    const photoId = mediaEnabled ? m.character?.photoId || '' : '';
    if ((avatar.dataset.photo || '') !== photoId) {
      avatar.dataset.photo = photoId;
      avatar.textContent = '✦';
      if (photoId) { avatar.textContent = ''; attachPicture(avatar, photoId); }
    }
    const pending = proposed.get(m.id);
    if (pending && Math.abs(pending.pos.x - m.x) < 0.1 && Math.abs(pending.pos.y - m.y) < 0.1) {
      clearTimeout(pending.timer); proposed.delete(m.id);
    }
    if (!drag?.moved || drag.id !== m.id) setTokenPos(wrapper, visiblePosition(m));
  }
  refreshControls();
}
function renderChat() {
  if (!state) return;
  const log = $('chat-log');
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 65;
  const oldLast = log.lastElementChild?.getAttribute('data-msg');
  const newLast = state.chat.at(-1)?.id;
  if (oldLast === newLast) return;
  log.replaceChildren();
  for (const chat of state.chat) {
    const item = element('div', `message ${chat.kind === 'roll' ? 'roll' : ''}`);
    item.dataset.msg = chat.id;
    const title = element('strong', '', chat.sender);
    const when = element('time','', new Date(chat.createdAt).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'}));
    title.appendChild(when);
    const content = element('p','',chat.text);
    item.appendChild(title); item.appendChild(content); log.appendChild(item);
  }
  if (atBottom || !oldLast) log.scrollTop = log.scrollHeight;
}
async function upload(file: File, kind: 'portrait'|'map'): Promise<string> {
  if (!mediaEnabled) throw new Error('O envio de imagens está desativado nesta beta.');
  if (file.size > (kind === 'map' ? 10_000_000 : 5_000_000)) throw new Error('Imagem ultrapassa o limite de tamanho.');
  if (!['image/jpeg','image/png','image/webp'].includes(file.type)) throw new Error('Use apenas JPG, PNG ou WebP.');
  const result = await api<{mediaId: string}>(`/api/rooms/${roomId}/media?kind=${kind}`, {
    method: 'POST', headers: { 'Content-Type': file.type }, body: file,
  });
  return result.mediaId;
}
function sheetField(id: string, value: string | number) { input(id).value = String(value); }
function number(id: string, lo: number, hi: number, fallback: number) {
  const raw = input(id).value.trim();
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) ? Math.min(hi, Math.max(lo, Math.round(parsed))) : fallback;
}
const attributes = ['str','dex','con','int','wis','cha'] as const;
function updateModifiers() {
  for (const attr of attributes) {
    const out = document.querySelector<HTMLElement>(`[data-modifier="${attr}"]`);
    if (!out) continue;
    const modifier = Math.floor((number(`c-${attr}`, 1, 30, 10) - 10) / 2);
    out.textContent = modifier >= 0 ? `+${modifier}` : String(modifier);
  }
}
function sheetPortrait(photoId: string | null | undefined) {
  const target = $('photo-preview'); target.textContent = '✧';
  if (mediaEnabled && photoId) { target.textContent = ''; attachPicture(target, photoId); }
  const remove = optional<HTMLButtonElement>('sheet-remove-photo');
  if (remove) { remove.disabled = !photoId; remove.hidden = !photoId; }
}
function openSheet() {
  sheetGeneration++;
  const c = requireMe()?.character;
  portraitFile = null;
  removePortrait = false;
  const title = optional('sheet-title');
  if (title) title.textContent = c ? 'Minha ficha' : 'Nova ficha';
  const mode = optional('sheet-mode');
  if (mode) mode.textContent = c ? 'Editar personagem' : 'Criar personagem';
  message('sheet-error','');
  sheetField('c-name', c?.name || '');
  sheetField('c-ancestry', c?.ancestry || 'Humano');
  sheetField('c-class', c?.className || 'Guerreiro');
  sheetField('c-level', c?.level ?? 1);
  sheetField('c-hp', c?.hp ?? 10);
  sheetField('c-maxhp', c?.maxHp ?? 10);
  sheetField('c-ac', c?.ac ?? 10);
  sheetField('c-story', c?.story || '');
  for (const key of attributes) sheetField(`c-${key}`, c?.attributes?.[key] ?? 10);
  updateModifiers();
  sheetPortrait(c?.photoId);
  $<HTMLDialogElement>('character-dialog').showModal();
}
function previewPhoto(file: File) {
  if (!mediaEnabled) return;
  if (!['image/jpeg','image/png','image/webp'].includes(file.type) || file.size > 5_000_000) {
    message('sheet-error','Use JPG, PNG ou WebP de até 5 MB.');
    return;
  }
  portraitFile = file;
  removePortrait = false;
  message('sheet-error','');
  const photo = $('photo-preview'); photo.replaceChildren();
  const remove = optional<HTMLButtonElement>('sheet-remove-photo');
  if (remove) { remove.disabled = false; remove.hidden = false; }
  const blob = URL.createObjectURL(file);
  const img = element('img'); img.src = blob;
  img.onload = () => URL.revokeObjectURL(blob);
  img.onerror = () => URL.revokeObjectURL(blob);
  photo.appendChild(img);
}
function matchesCharacter(a: Character | null | undefined, b: Character) {
  return !!a && (['name','ancestry','className','level','hp','maxHp','ac','story','photoId'] as const).every(key => a[key] === b[key])
    && attributes.every(key => a.attributes[key] === b.attributes[key]);
}
function resolveSheet(error = '') {
  clearTimeout(savingSheet?.timer);
  savingSheet = null;
  $<HTMLButtonElement>('save-sheet').disabled = false;
  if (error) message('sheet-error', error);
}
async function saveSheet(ev: Event) {
  ev.preventDefault();
  const button = $<HTMLButtonElement>('save-sheet');
  if (button.disabled) return;
  const generation = sheetGeneration;
  button.disabled = true;
  message('sheet-error','');
  try {
    const existing = requireMe()?.character;
    const name = input('c-name').value.trim();
    if (!name) throw new Error('Dê um nome ao personagem.');
    const maxHp = number('c-maxhp',1,999,10);
    const hp = number('c-hp',0,999,10);
    if (hp > maxHp) throw new Error('A vida atual não pode exceder a vida máxima.');
    if (ws?.readyState !== WebSocket.OPEN) throw new Error('Aguarde a conexão com a sala.');
    const queuedPortrait = portraitFile;
    const attrs = { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 };
    for (const attr of attributes) attrs[attr] = number(`c-${attr}`, 1, 30, 10);
    const c: Character = {
      name, ancestry: input('c-ancestry').value.trim(), className: input('c-class').value.trim(),
      level: number('c-level',1,20,1), hp, maxHp,
      ac: number('c-ac',0,99,10), story: $<HTMLTextAreaElement>('c-story').value.trim(),
      photoId: removePortrait ? null : existing?.photoId || null, attributes: attrs,
    };
    if (mediaEnabled && queuedPortrait) c.photoId = await upload(queuedPortrait, 'portrait');
    if (generation !== sheetGeneration) return;
    if (!send({ type: 'character', character: c })) throw new Error('Aguarde a conexão com a sala.');
    savingSheet = { character: c, timer: window.setTimeout(() => resolveSheet('A sala não confirmou a ficha. Confira a conexão e tente de novo.'), 4500) };
  } catch(e) {
    if (generation === sheetGeneration) resolveSheet(errorText(e));
  }
}

$('create-form').addEventListener('submit', createRoom);
$('join-form').addEventListener('submit', joinRoom);
$('back-home').addEventListener('click', () => { history.replaceState(null,'',location.pathname); showWelcome(null); message('welcome-error',''); });
function refreshInviteControls() {
  const generate = $<HTMLButtonElement>('copy-link');
  generate.hidden = !isMaster();
  generate.disabled = state?.joinOpen === false || generatingInvite;
  generate.textContent = generatingInvite ? 'Gerando…' : 'Gerar convite individual';
}
function hideInviteLink() {
  shownInvite = '';
  const link = optional<HTMLInputElement>('invite-url');
  if (link) { link.value = ''; link.hidden = true; }
}
function clearInviteDisplay() {
  hideInviteLink();
  inviteRequest++;
  inviteRoster = '';
  clearTimeout(inviteExpiryTimer);
  const inviteList = optional<HTMLUListElement>('invite-list');
  if (inviteList) { inviteList.replaceChildren(); inviteList.hidden = true; }
  const feedback = optional('invite-feedback');
  if (feedback) feedback.textContent = '';
}
function inviteFeedback(text: string) {
  const target = optional('invite-feedback');
  if (target) target.textContent = text;
  else message('board-message', text);
}
const inviteDate = (timestamp: number) => new Date(timestamp).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
async function loadInvites() {
  const list = optional<HTMLUListElement>('invite-list');
  if (!list || !roomId || !isMaster()) return;
  const id = roomId;
  const request = ++inviteRequest;
  list.hidden = false;
  if (!list.childElementCount) list.appendChild(element('li', 'invite-row', 'Carregando convites…'));
  try {
    const data = await api<{ invites: Invite[] }>(`/api/rooms/${id}/invites`);
    if (request !== inviteRequest || id !== roomId || !isMaster()) return;
    const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement) ? document.activeElement.dataset.revokeInvite : undefined;
    const rows = data.invites.map(invite => {
      const row = element('li', 'invite-row');
      const detail = element('div', 'invite-detail');
      const label = inviteStatusLabel[invite.status];
      detail.appendChild(element('strong', 'invite-kind', label));
      detail.appendChild(element('small', 'invite-time', `Criado ${inviteDate(invite.createdAt)} · validade até ${inviteDate(invite.expiresAt)}`));
      row.appendChild(detail);
      if (invite.status === 'active') {
        const revoke = element('button', 'btn invite-revoke', 'Revogar');
        revoke.type = 'button';
        revoke.dataset.revokeInvite = invite.inviteId;
        revoke.setAttribute('aria-label', `Revogar convite de ${inviteDate(invite.createdAt)}`);
        revoke.addEventListener('click', () => void revokeInvite(invite, revoke));
        row.appendChild(revoke);
      }
      return row;
    });
    list.replaceChildren(...(rows.length ? rows : [element('li', 'invite-row', 'Nenhum convite criado nesta sala.')]));
    if (focused) [...list.querySelectorAll<HTMLButtonElement>('[data-revoke-invite]')].find(button => button.dataset.revokeInvite === focused)?.focus({ preventScroll: true });
    const shown = data.invites.find(invite => invite.inviteId === shownInvite);
    if (shown && shown.status !== 'active') hideInviteLink();
    clearTimeout(inviteExpiryTimer);
    const next = Math.min(...data.invites.filter(invite => invite.status === 'active').map(invite => invite.expiresAt));
    if (Number.isFinite(next)) inviteExpiryTimer = window.setTimeout(() => void loadInvites(), Math.min(2147483647, Math.max(5000, next - Date.now() + 1000)));
  } catch {
    if (request !== inviteRequest || id !== roomId || !isMaster()) return;
    const row = element('li', 'invite-row');
    row.appendChild(element('span', '', 'Não foi possível carregar os convites.'));
    const retry = element('button', 'btn', 'Tentar novamente');
    retry.type = 'button';
    retry.addEventListener('click', () => void loadInvites());
    row.appendChild(retry);
    list.replaceChildren(row);
  }
}
async function revokeInvite(invite: Invite, button: HTMLButtonElement) {
  if (!isMaster() || invite.status !== 'active' || !roomId || button.disabled) return;
  if (!window.confirm('Revogar este convite? O link não poderá mais ser usado.')) return;
  const id = roomId;
  button.disabled = true;
  try {
    await api(`/api/rooms/${id}/invites/${encodeURIComponent(invite.inviteId)}`, { method: 'DELETE' });
    if (id !== roomId || !isMaster()) return;
    if (shownInvite === invite.inviteId) hideInviteLink();
    inviteFeedback('Convite revogado.');
    await loadInvites();
    if (button === document.activeElement || document.activeElement === document.body) $('copy-link').focus({ preventScroll: true });
  } catch (e) {
    if (id === roomId && isMaster()) {
      inviteFeedback(errorText(e));
      void loadInvites();
    }
  } finally { button.disabled = false; }
}
function refreshMediaControls() {
  $('map-upload-btn').hidden = !isMaster() || !mediaEnabled;
  input('map-file').disabled = !isMaster() || !mediaEnabled;
  input('portrait-file').disabled = !mediaEnabled;
  const label = optional('portrait-upload-btn') ?? input('portrait-file').closest('label');
  if (label) label.hidden = !mediaEnabled;
  const portraitHelp = optional('portrait-help');
  if (portraitHelp) portraitHelp.textContent = mediaEnabled
    ? 'O retrato vira seu token. JPG, PNG ou WebP, até 5 MB.'
    : 'Envio de retratos desativado nesta beta. Seu símbolo continua no tabuleiro.';
  const mapHelp = optional('map-media-status');
  if (mapHelp) {
    mapHelp.hidden = mediaEnabled;
    mapHelp.textContent = mediaEnabled ? '' : 'Envio de mapas desativado na beta. A grade e os tokens continuam disponíveis.';
  }
}
async function fetchMediaCapability() {
  try {
    const health = await api<{ mediaEnabled?: boolean }>('/api/health', {}, false);
    mediaEnabled = health.mediaEnabled === true;
  } catch { mediaEnabled = false; }
  refreshMediaControls();
  if (state) render();
}
$('copy-link').addEventListener('click', async () => {
  if (!isMaster() || !roomId || state?.joinOpen === false || generatingInvite) return;
  const id = roomId;
  const btn = $<HTMLButtonElement>('copy-link');
  generatingInvite = true;
  btn.disabled = true;
  btn.textContent = 'Gerando…';
  try {
    const data = await api<{ inviteId: string; inviteToken: string; expiresAt: number }>(`/api/rooms/${id}/invites`, { method: 'POST' });
    if (id !== roomId || !isMaster()) return;
    if (!invitePattern.test(data.inviteToken) || !Number.isFinite(data.expiresAt)) throw new Error('A sala não retornou um convite válido.');
    const link = new URL(location.pathname, location.origin);
    link.searchParams.set('room', id);
    link.hash = new URLSearchParams({ invite: data.inviteToken }).toString();
    const raw = link.toString();
    const field = optional<HTMLInputElement>('invite-url');
    if (field) { field.value = raw; field.hidden = false; }
    shownInvite = data.inviteId;
    const expires = inviteDate(data.expiresAt);
    void loadInvites();
    let copied = false;
    try { await navigator.clipboard.writeText(raw); copied = true; } catch { /* Input fallback below. */ }
    if (!copied) {
      if (field) { field.focus(); field.select(); }
      else window.prompt('Copie o convite de uso único:', raw);
    }
    inviteFeedback(`${copied ? 'Convite copiado.' : 'Convite pronto para copiar.'} Envie para uma pessoa. Expira em ${expires}.`);
  } catch (e) { inviteFeedback(errorText(e)); }
  finally { generatingInvite = false; refreshInviteControls(); }
});
optional<HTMLInputElement>('invite-url')?.addEventListener('focus', event => (event.currentTarget as HTMLInputElement).select());
$('edit-character').addEventListener('click', openSheet);
$<HTMLDialogElement>('character-dialog').addEventListener('close', () => { sheetGeneration++; resolveSheet(); });
optional('join-lock')?.addEventListener('click', () => {
  if (isMaster() && state && !send({ type: 'setJoinOpen', open: state.joinOpen === false })) {
    message('board-message', 'Sem conexão para atualizar a entrada.');
  }
});
optional('board-clear-map')?.addEventListener('click', () => {
  if (isMaster() && state?.mapId && !send({ type: 'map', mediaId: null })) {
    message('board-message', 'Sem conexão para remover o mapa.');
  }
});
$('close-sheet').addEventListener('click', () => $<HTMLDialogElement>('character-dialog').close());
$('portrait-file').addEventListener('change', (ev: Event) => {
  const file = (ev.target as HTMLInputElement).files?.[0]; if (file) previewPhoto(file);
  (ev.target as HTMLInputElement).value = '';
});
$('character-form').addEventListener('submit', saveSheet);
for (const attr of attributes) input(`c-${attr}`).addEventListener('input', updateModifiers);
optional('sheet-remove-photo')?.addEventListener('click', () => {
  portraitFile = null; removePortrait = true;
  message('sheet-error', '');
  sheetPortrait(null);
});
$('map-file').addEventListener('change', async ev => {
  const file = (ev.target as HTMLInputElement).files?.[0];
  if (!file || !mediaEnabled || !isMaster()) return;
  message('board-message','Enviando mapa...');
  try { const mediaId = await upload(file,'map'); if (!send({type:'map',mediaId})) throw new Error('Sem conexão para aplicar o mapa.'); message('board-message','Imagem enviada. Aguardando atualização do mapa.'); }
  catch(e) { message('board-message',errorText(e)); }
  (ev.target as HTMLInputElement).value = '';
});
optional<HTMLSelectElement>('move-target')?.addEventListener('change', event => chooseToken((event.target as HTMLSelectElement).value));
optional('board-move-mode')?.addEventListener('click', () => {
  placementMode(!placing);
  message('board-message', placing ? 'Toque no mapa para posicionar o token selecionado.' : 'Modo posicionar desativado.');
});
optional('board-grid-toggle')?.addEventListener('click', event => {
  const hidden = $('board').classList.toggle('grid-hidden');
  (event.currentTarget as HTMLElement).setAttribute('aria-pressed', String(!hidden));
});
for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-move]')) {
  btn.addEventListener('click', () => {
    const direction = btn.dataset.move as Direction;
    if (direction in offsets && selected) nudge(selected, direction);
  });
}
$('board').addEventListener('click', event => {
  if (!placing || !selected || (event.target as HTMLElement).closest('.token')) return;
  requestMove(selected, boardPos(event.clientX, event.clientY));
  placementMode(false);
});
$('chat-form').addEventListener('submit', e => {
  e.preventDefault(); const text = input('chat-input').value.trim();
  if (!text) return;
  if (send({ type:'chat', text })) input('chat-input').value = '';
});
for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-roll]')) {
  btn.addEventListener('click', () => send({ type:'roll', faces: Number(btn.dataset.roll?.slice(1)) }));
}
window.addEventListener('beforeunload', () => {
  closedByUser = true;
  for (const value of mediaCache.values()) value.then(url => URL.revokeObjectURL(url)).catch(() => {});
});
refreshMediaControls();
refreshInviteControls();
void fetchMediaCapability();
const current = new URL(location.href).searchParams.get('room')?.toUpperCase() || '';
if (/^[A-F0-9]{14}$/.test(current)) {
  const stored = localStorage.getItem(sessionKey(current));
  if (stored) void enter(current, stored); else showWelcome(current);
} else showWelcome(null);
