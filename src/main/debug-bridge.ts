import crypto from 'node:crypto'
import fs from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { BrowserWindow, app, type NativeImage } from 'electron'
import type { EntryInput, EntryPatch, Settings, SyncAction } from '../shared/types'
import { applyAvatarProcess } from './avatar'
import { readClipboard, writeClipboard } from './clipboard'
import { AppError } from './errors'
import { saveSettingsWithLoginItem } from './ipc'
import type { VaultService } from './service'
import type { SyncService } from './sync'
import { openExternalSafe } from './window'

/**
 * 应用内嵌 AI 接口（遵循《应用内嵌AI接口》skill 规范，独立模块 + 单点挂载，符合开闭原则）。
 *
 * 安全与开关：
 * - 只在 SQUIRREL_DEBUG_API=1 时由 index.ts 挂载，默认关闭。
 * - 只绑定 127.0.0.1；端口默认 SQUIRREL_DEBUG_PORT 或 38474（被占用自动递增并把真实端口写入发现文件）。
 * - 除 /ping 与 /agent/manifest 外全部要求 token（Authorization: Bearer、X-Debug-Token 或 ?token=）。
 * - token 取自 SQUIRREL_DEBUG_TOKEN 或启动时随机生成，连同端口/pid/instanceId 写入
 *   <userData>/debug-bridge.json（权限 0o600），进程正常退出时自动清理本实例发现文件。
 * - 全程不调用 win.focus()（不抢系统前台焦点）；UI 逻辑派发到渲染主线程执行；动作全局串行队列防并发叠弹窗。
 * - 弹窗遮挡保护：有弹窗打开时禁止点击/填写背景层控件，返回结构化 MODAL_BLOCKING；提供 close_top_modal / close_all_modals / reset_ui。
 */

const PROTOCOL_VERSION = '1.0'
const INSTANCE_ID = 'inst_' + crypto.randomBytes(8).toString('hex')
const MAX_BODY = 32 * 1024 * 1024

export interface DebugBridgeDeps {
  service: VaultService
  sync: SyncService
}

export interface DebugBridgeHandle {
  server: http.Server
  get port(): number
  get url(): string
  readonly token: string
  ready: Promise<{ port: number; url: string; token: string }>
  close(): Promise<void>
}

type ParamType = 'string' | 'number' | 'boolean' | 'object' | 'array'

interface ParamSpec {
  name: string
  type: ParamType
  required?: boolean
  default?: unknown
  enum?: string[]
  description?: string
}

interface ActionSpec {
  id: string
  title: string
  category: string
  description?: string
  level: 'safe' | 'normal' | 'danger'
  danger: boolean
  params: ParamSpec[]
  returns?: string
  recordable?: boolean
}

interface ActionEntry extends ActionSpec {
  run: (params: Record<string, unknown>, ctx: TaskRunContext) => Promise<unknown> | unknown
}

interface TaskRunContext {
  taskId: string
  signal: AbortSignal
  sleep: (ms: number) => Promise<void>
  runInPage: (script: string) => Promise<unknown>
}

interface TaskRecord {
  id: string
  action: string
  status: 'queued' | 'running' | 'done' | 'error' | 'cancelled'
  params: Record<string, unknown>
  result?: unknown
  error?: { code: string; message: string; hint?: string }
  startedAt: number
  finishedAt?: number
  controller: AbortController
}

class AgentError extends Error {
  constructor(
    public code: string,
    message: string,
    public hint?: string,
    public status = 200,
  ) {
    super(message)
    this.name = 'AgentError'
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function toAgentError(e: unknown): { code: string; message: string; hint?: string } {
  if (e instanceof AgentError) return { code: e.code, message: e.message, ...(e.hint ? { hint: e.hint } : {}) }
  if (e instanceof AppError) return { code: e.code, message: e.message }
  const msg = errText(e)
  return { code: 'INTERNAL_ERROR', message: msg, hint: '可查看 /agent/errors 或 /agent/logs 获取渲染层错误信息' }
}

const SENSITIVE_KEY = /password|secret|token|base64|avatar|image|clipboard/i
function redactParams(value: unknown, depth = 0, keyHint = ''): unknown {
  if (keyHint && SENSITIVE_KEY.test(keyHint)) {
    if (typeof value === 'string') return `<redacted:len=${value.length}>`
    return '<redacted>'
  }
  if (typeof value === 'string') return value.length > 240 ? `${value.slice(0, 120)}…<len=${value.length}>` : value
  if (Array.isArray(value)) return depth > 3 ? `<array:${value.length}>` : value.slice(0, 30).map((v) => redactParams(v, depth + 1))
  if (value && typeof value === 'object') {
    if (depth > 3) return '<object>'
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactParams(v, depth + 1, k)
    return out
  }
  return value
}

/* ===================== 渲染进程内执行的脚本（纯字符串，无外部闭包依赖） ===================== */

const COMMON_JS = `
const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
const visible = (el) => !!el && el.getClientRects().length > 0;
const allModals = () => [...document.querySelectorAll('.modal.show')];
const topModal = () => { const ms = allModals(); return ms.length ? ms[ms.length - 1] : null; };
const modalTitles = () => allModals().map((m) => norm((m.querySelector('h3') || {}).innerText || '弹窗'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const modalTitlesNow = () => modalTitles();
const isPwInput = (el) => {
  if (!el || el.tagName !== 'INPUT') return false;
  if (el.type === 'password') return true;
  if (el.closest && el.closest('.pw-input-wrap')) return true;
  const lab = el.closest ? el.closest('label') : null;
  const lt = lab ? norm([...lab.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('')) : '';
  return /密码/.test(lt);
};
const toastText = () => { const t = document.querySelector('.toast.show'); return t ? norm(t.innerText) : null; };
const dispatchEsc = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
const setNativeValue = (el, value) => {
  const v = String(value == null ? '' : value);
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : (el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
  const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
  if (el.type !== 'password' || true) { try { el.focus({ preventScroll: true }); } catch (e) {} }
  if (setter) setter.call(el, v); else el.value = v;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
const modalGuardError = () => {
  const titles = modalTitles();
  return { ok: false, code: 'MODAL_BLOCKING', message: '当前有未关闭弹窗：' + (titles.join('、') || '未知弹窗') + '，禁止操作背景控件', hint: '请先调用 close_top_modal 或 close_all_modals 关闭弹窗，或操作当前弹窗内部控件' };
};
const findByTextIn = (root, text, exact, matchTitle) => {
  const target = norm(text);
  if (!target) return null;
  const els = [...root.querySelectorAll('button, [role="button"], a, .cat, .vault-card, .item, .dev-card, .usb-bar, .connect, .usb-connect, .btn')].filter(visible);
  if (exact) {
    const m = els.find((e) => norm(e.innerText) === target || (matchTitle && norm(e.getAttribute('title')) === target));
    if (m) return m;
  }
  const mt = els.find((e) => matchTitle && norm(e.getAttribute('title')) === target);
  if (mt) return mt;
  return els.find((e) => norm(e.innerText).startsWith(target)) || els.find((e) => norm(e.innerText).includes(target)) || els.find((e) => matchTitle && norm(e.getAttribute('title')).includes(target)) || null;
};
`

/** 在页面内查找要点击的目标（带弹窗遮挡保护），返回元素或结构化错误对象（区分靠 '__el' 标记） */
function clickInPageScript(opts: Record<string, unknown>, allowHidden = false): string {
  return `(() => {
    ${COMMON_JS}
    const opts = ${JSON.stringify(opts)};
    const allowHidden = ${allowHidden ? 'true' : 'false'};
    const m = topModal();
    const searchRoot = m || document;
    let el = null;
    if (opts.ref) el = searchRoot.querySelector(opts.ref);
    if (!el && opts.testid) el = searchRoot.querySelector('[data-testid="' + String(opts.testid).replace(/"/g, '') + '"]');
    if (!el && opts.selector) {
      try { el = searchRoot.querySelector(opts.selector); } catch (e) { return { ok: false, code: 'INVALID_SELECTOR', message: '选择器非法：' + e.message }; }
    }
    if (!el && opts.text) el = findByTextIn(searchRoot, opts.text, Boolean(opts.exact), true);
    if (!el) {
      if (m) {
        const e = modalGuardError();
        return { ok: false, code: 'MODAL_BLOCKING', message: '弹窗「' + modalTitles().join('、') + '」打开中，未在弹窗内找到目标，已拦截对背景的操作', hint: e.hint };
      }
      return { ok: false, code: 'ELEMENT_NOT_FOUND', message: '找不到目标控件（' + JSON.stringify(opts).slice(0, 160) + '）', hint: '先调用 GET /agent/state 查看当前 page 与 tree 中的可用控件，必要时先切换页面或打开对应弹窗' };
    }
    if (!allowHidden && !visible(el)) return { ok: false, code: 'ELEMENT_NOT_VISIBLE', message: '目标控件当前不可见', hint: '可改用专用语义动作（内部支持直接触发 React 回调）或先切换到该控件所在页面/分类' };
    if (m && !m.contains(el)) return modalGuardError();
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { ok: false, code: 'ELEMENT_DISABLED', message: '目标控件当前处于禁用（disabled）状态' };
    const label = norm(el.innerText || el.getAttribute('title') || el.getAttribute('aria-label') || '');
    el.click();
    return { ok: true, clicked: label.slice(0, 80), tag: el.tagName, testid: el.getAttribute('data-testid') || undefined };
  })()`
}

function stateInPageScript(depth: number, onlyVisible: boolean): string {
  return `(() => {
    ${COMMON_JS}
    const page = document.querySelector('.loading-screen') ? 'loading' : (document.querySelector('.vault-body') ? 'vault' : 'home');
    const vaultBody = document.querySelector('.vault-body');
    const vaultId = vaultBody ? vaultBody.getAttribute('data-vault-id') : null;
    const m = topModal();
    const titles = modalTitles();
    const scopeRoot = m ? (m.querySelector('.sheet') || m) : document;

    const buildSelector = (el) => {
      if (el.id) return '#' + CSS.escape(el.id);
      const dt = el.getAttribute('data-testid');
      if (dt) return '[data-testid="' + dt + '"]';
      const de = el.getAttribute('data-entry-id');
      if (de) return '[data-entry-id="' + de + '"]';
      const dc = el.getAttribute('data-cat-id');
      if (dc) return '[data-cat-id="' + dc + '"]';
      if (el.tagName === 'BUTTON') {
        const t = el.getAttribute('title');
        if (t) return 'button[title="' + t.replace(/"/g, '') + '"]';
      }
      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && parts.length < 5 && cur !== document.body) {
        let s = cur.tagName.toLowerCase();
        if (cur.classList && cur.classList.length) s += '.' + [...cur.classList].slice(0, 2).join('.');
        const parent = cur.parentElement;
        if (parent) {
          const same = [...parent.children].filter((c) => c.tagName === cur.tagName);
          if (same.length > 1) s += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
        }
        parts.unshift(s);
        cur = parent;
      }
      return parts.join(' > ');
    };

    const maxDepth = ${Math.max(1, Math.min(8, depth))};
    const onlyVis = ${onlyVisible ? 'true' : 'false'};
    const candidates = [...scopeRoot.querySelectorAll('button, [role="button"], input, select, textarea, a[href], [data-testid]')];
    const tree = [];
    for (let i = 0; i < candidates.length && tree.length < 160; i++) {
      const el = candidates[i];
      if (onlyVis && !visible(el)) continue;
      let d = 0; let p = el;
      while (p && p !== scopeRoot && p.parentElement) { d++; p = p.parentElement; }
      if (d > maxDepth + 6) continue;
      const r = el.getBoundingClientRect();
      const isPasswordInput = isPwInput(el);
      tree.push({
        ref: buildSelector(el),
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || (el.tagName === 'INPUT' ? 'input' : el.tagName.toLowerCase()),
        text: isPasswordInput ? '' : norm(el.innerText || el.getAttribute('title') || el.getAttribute('aria-label') || '').slice(0, 80),
        testid: el.getAttribute('data-testid') || undefined,
        title: el.getAttribute('title') || undefined,
        type: el.getAttribute('type') || undefined,
        placeholder: el.getAttribute('placeholder') || undefined,
        disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
        value: el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
          ? (isPasswordInput ? undefined : String(el.value).slice(0, 200))
          : undefined,
        value_length: isPasswordInput ? String(el.value || '').length : undefined,
        bbox: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      });
    }

    const categories = [...document.querySelectorAll('.cat')].filter(visible).map((el) => ({
      id: el.getAttribute('data-cat-id'),
      name: norm((el.querySelector('.c-name') || {}).innerText || ''),
      count: Number(norm((el.querySelector('.c-n') || {}).innerText || '0')) || 0,
      active: el.classList.contains('active'),
    }));
    const entries = [...document.querySelectorAll('.item')].filter(visible).map((el) => ({
      id: el.getAttribute('data-entry-id'),
      title: norm((el.querySelector('b') || {}).innerText || ''),
      subtitle: norm((el.querySelector('.it-tx span') || {}).innerText || ''),
      time: norm((el.querySelector('.it-time') || {}).innerText || ''),
      active: el.classList.contains('active'),
    }));
    const vaults = [...document.querySelectorAll('.vault-card')].filter(visible).map((el) => ({
      id: el.getAttribute('data-vault-id'),
      name: norm((el.querySelector('.v-tx b') || {}).innerText || ''),
      subtitle: norm((el.querySelector('.v-tx span') || {}).innerText || ''),
    }));

    const ae = document.activeElement;
    const aeIsPw = ae && ae.tagName === 'INPUT' && ae.type === 'password';
    const labelOf = (el) => {
      if (!el) return null;
      const lab = el.closest ? el.closest('label') : null;
      if (!lab) return el.getAttribute && (el.getAttribute('title') || el.getAttribute('aria-label'));
      return norm([...lab.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(''));
    };

    const formFields = {};
    if (m) {
      const labels = [...m.querySelectorAll('label')];
      for (const lab of labels) {
        const name = labelOf(lab);
        const inp = lab.querySelector('input, textarea, select');
        if (name && inp) {
          const isPw = isPwInput(inp);
          if (isPw) formFields[name] = { masked: true, length: String(inp.value || '').length };
          else if (inp.tagName === 'SELECT') formFields[name] = { value: inp.value, selected_label: norm(inp.selectedOptions && inp.selectedOptions[0] ? inp.selectedOptions[0].innerText : '') };
          else formFields[name] = { value: String(inp.value || '').slice(0, 300) };
        }
      }
    }

    const activeVaultName = page === 'vault' ? norm((document.querySelector('.vault-head b') || {}).innerText || '') : null;
    const activeCategory = categories.find((c) => c.active) || null;
    const detailTitleEl = document.querySelector('.detail .d-title, .detail h2, .detail h3');

    return {
      page,
      title: document.title,
      vault_id: vaultId,
      vault_name: activeVaultName,
      active_category: activeCategory ? { id: activeCategory.id, name: activeCategory.name } : null,
      detail_title: detailTitleEl ? norm(detailTitleEl.innerText) : null,
      modal: titles.length ? titles[titles.length - 1] : null,
      modals: { count: titles.length, titles, top: titles.length ? titles[titles.length - 1] : null },
      lock_modal_open: titles.includes('输入进入密码'),
      drawer: { open: Boolean(document.querySelector('.body.drawer-open')), peek: Boolean(document.querySelector('.body.edge-peek')) },
      toast: toastText(),
      focused: ae ? { tag: ae.tagName.toLowerCase(), label: labelOf(ae), type: ae.getAttribute('type') || undefined, placeholder: ae.getAttribute('placeholder') || undefined } : null,
      categories: page === 'vault' ? categories : [],
      entries: page === 'vault' ? entries : [],
      vaults: page === 'home' ? vaults : [],
      search_query: (document.querySelector('.search input') && document.querySelector('.search input').value) || '',
      form: formFields,
      summary_text: norm(document.body.innerText).slice(0, 600),
      tree,
    };
  })()`
}

function legacyStatePageScript(): string {
  return `(() => {
    return {
      hash: location.hash,
      title: document.title,
      text: (document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1500),
      drawerOpen: !!document.querySelector('.body.drawer-open'),
      buttons: [...document.querySelectorAll('button')].map((b) => (b.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean).slice(0, 80),
    };
  })()`
}

/** DOM 轻量签名：供后台 watcher 检测状态变化以递增 state_version 并推送 SSE */
const DOM_SIGNATURE_JS = `(() => {
  const ms = [...document.querySelectorAll('.modal.show')];
  const mt = ms.map((m) => (m.querySelector('h3') ? m.querySelector('h3').innerText : '')).join(',');
  const vt = document.querySelector('.vault-head b') ? document.querySelector('.vault-head b').innerText : '';
  const cnt = document.querySelectorAll('.item').length + ':' + document.querySelectorAll('.vault-card').length;
  const toast = document.querySelector('.toast.show') ? document.querySelector('.toast.show').innerText : '';
  const dr = document.querySelector('.body.drawer-open') ? '1' : '0';
  const act = document.querySelector('.cat.active .c-name') ? document.querySelector('.cat.active .c-name').innerText : '';
  return location.pathname + '|' + ms.length + '|' + mt + '|' + vt + '|' + cnt + '|' + toast + '|' + dr + '|' + act;
})()`

/* ===================== 语义动作注册表 ===================== */

function buildActionEntries(deps: DebugBridgeDeps): ActionEntry[] {
  const { service, sync } = deps

  const notifyUi = () => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('nima:changed')
    }
  }

  const mainWin = (): BrowserWindow => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win || win.isDestroyed()) throw new AgentError('NO_WINDOW', '当前没有可用的主窗口', '确认应用窗口已打开', 503)
    return win
  }

  const runInPage = async (script: string): Promise<unknown> => {
    const win = mainWin()
    try {
      return await win.webContents.executeJavaScript(script, false)
    } catch (e) {
      throw new AgentError('RENDER_EVAL_ERROR', '页面脚本执行失败：' + errText(e), '若刚刷新过页面请稍后重试')
    }
  }

  const callRendererApi = async <T = unknown>(method: string, args: unknown[]): Promise<T> => {
    const script = `(async () => {
      try {
        const res = await window.nima[${JSON.stringify(method)}](...${JSON.stringify(args)});
        return { ok: true, value: res };
      } catch (e) {
        return { ok: false, message: String(e && e.message ? e.message : e) };
      }
    })()`
    const r = (await runInPage(script)) as { ok: boolean; value?: T; message?: string }
    if (!r || !r.ok) throw new AppError('ipc_call_failed', r?.message || `window.nima.${method} 调用失败`, 400)
    return r.value as T
  }

  const doUiClick = async (opts: Record<string, unknown>, allowHidden = false): Promise<Record<string, unknown>> => {
    const res = (await runInPage(clickInPageScript(opts, allowHidden))) as Record<string, unknown>
    if (!res || res.ok !== true) {
      throw new AgentError(String(res?.code || 'CLICK_FAILED'), String(res?.message || '点击失败'), res?.hint ? String(res.hint) : undefined)
    }
    await new Promise((r) => setTimeout(r, 100))
    return res
  }

  const ensureNoModalUnlessForce = async (force: unknown) => {
    const st = (await runInPage(stateInPageScript(2, true))) as { modals: { count: number; titles: string[] } }
    if (st.modals.count > 0) {
      if (force === true) {
        await closeAllModalsInternal()
        await new Promise((r) => setTimeout(r, 120))
      } else {
        throw new AgentError(
          'MODAL_ALREADY_OPEN',
          `已有弹窗未关闭：${st.modals.titles.join('、')}`,
          '请先调用 close_top_modal / close_all_modals 关闭已有弹窗，或传 force:true 先关闭再执行',
        )
      }
    }
  }

  /** 点击打开弹窗的动作后，确认确实有 Modal 打开；否则把真实 toast 原因作为结构化错误抛出 */
  const requireModalOpened = async (what: string, extraAction?: () => Promise<unknown>) => {
    const deadline = Date.now() + 1800
    while (Date.now() < deadline) {
      const st = (await runInPage(`(() => { ${COMMON_JS} return { count: allModals().length, titles: modalTitles(), toast: toastText() }; })()`)) as { count: number; titles: string[]; toast: string | null }
      if (st.count > 0) return { opened: true, modals: st.titles }
      await new Promise((r) => setTimeout(r, 80))
    }
    const st = (await runInPage(`(() => { ${COMMON_JS} return { count: allModals().length, toast: toastText() }; })()`)) as { count: number; toast: string | null }
    if (st.count === 0) {
      const hint = what.includes('密码项') ? '若当前保险库还没有分类，请先调用 create_category 或 open_new_category 新建分类；或确认已选中某个分类' : '请先调用 GET /agent/state 检查当前页面与按钮可用状态'
      throw new AgentError('MODAL_NOT_OPENED', `「${what}」未弹出窗口${st.toast ? `（页面提示：${st.toast}）` : ''}`, hint)
    }
    void extraAction
    return { opened: true }
  }

  /** 跨页面统一进入目标保险库：已在库内先回首页（点锁定按钮），再点库卡片，可选自动通过进入密码门禁 */
  const navigateToVaultInternal = async (vidInput: string, entryPassword?: string, force = false): Promise<Record<string, unknown>> => {
    const vid = vidInput
    await ensureNoModalUnlessForce(force)
    const r = (await runInPage(`(async () => {
      ${COMMON_JS}
      if (!document.querySelector('.vault-card[data-vault-id="' + ${JSON.stringify(vid)} + '"]')) {
        const back = [...document.querySelectorAll('.side button')].find((b) => norm(b.innerText).includes('锁定') || norm(b.innerText).includes('返回'));
        if (back) { back.click(); await sleep(300); }
      }
      const card = document.querySelector('.vault-card[data-vault-id="' + ${JSON.stringify(vid)} + '"]');
      if (!card) return { ok: false, code: 'NOT_ON_PAGE', message: '首页上找不到该保险库卡片：' + ${JSON.stringify(vid)} };
      card.click();
      await sleep(260);
      return { ok: true, lock_modal: modalTitles().includes('输入进入密码'), page: document.querySelector('.vault-body') ? 'vault' : 'home' };
    })()`)) as Record<string, unknown>
    if (!r.ok) throw new AgentError(String(r.code || 'NOT_ON_PAGE'), String(r.message))

    if (r.lock_modal && entryPassword) {
      const fill = (await runInPage(setTextInPage({ label: '进入密码', value: entryPassword }))) as { ok: boolean }
      if (fill.ok) {
        await doUiClick({ text: '进入', exact: true })
        await new Promise((res) => setTimeout(res, 260))
      }
    }
    const after = (await runInPage(`(() => { ${COMMON_JS} return { page: document.querySelector('.vault-body') ? 'vault' : 'home', lock_modal: modalTitles().includes('输入进入密码'), modals: modalTitles() }; })()`)) as Record<string, unknown>
    return { ok: true, opened: after.page === 'vault', page: after.page, lock_modal: after.lock_modal, modals: after.modals, vault_id: vid }
  }


  const closeAllModalsInternal = async (): Promise<number> => {
    const r = (await runInPage(`(async () => {
      ${COMMON_JS}
      let steps = 0;
      while (topModal() && steps < 20) {
        dispatchEsc();
        await sleep(50);
        steps++;
      }
      // 兜底：非标准弹层点其右上角关闭按钮
      let extra = 0;
      while (document.querySelector('.modal.show') && extra < 10) {
        const ms = allModals();
        const top = ms[ms.length - 1];
        const btn = top && top.querySelector('button[title="关闭"], .sheet-head .icon-btn');
        if (btn) btn.click(); else break;
        await sleep(50);
        extra++;
      }
      return { steps, remaining: allModals().length };
    })()`)) as { steps: number; remaining: number }
    return r.steps
  }

  const pickVaultId = (p: Record<string, unknown>): string => {
    if (typeof p.vault_id === 'string' && p.vault_id.trim()) return p.vault_id.trim()
    if (typeof p.vaultId === 'string' && p.vaultId.trim()) return p.vaultId.trim()
    const summaries = service.listVaultSummaries()
    if (summaries.length === 1) return summaries[0].id
    throw new AgentError('INVALID_PARAMS', '缺少 vault_id（且当前保险库数量不是 1 个，无法唯一推断）', '传入明确的 vault_id 参数，可先 list_vaults 查询')
  }

  const pickCategoryId = (vaultId: string, p: Record<string, unknown>): string => {
    const explicit = typeof p.category_id === 'string' && p.category_id.trim() ? p.category_id.trim() : (typeof p.categoryId === 'string' ? p.categoryId.trim() : '')
    if (explicit) return explicit
    const cats = service.listCategories(vaultId)
    if (cats.length) return cats[0].id
    return service.createCategory(vaultId, { name: '默认分类' }).id
  }

  const pickEntryId = (vaultId: string, p: Record<string, unknown>): string => {
    const explicit = typeof p.entry_id === 'string' && p.entry_id.trim() ? p.entry_id.trim() : (typeof p.entryId === 'string' ? p.entryId.trim() : '')
    if (explicit) return explicit
    throw new AgentError('INVALID_PARAMS', '缺少 entry_id', '先通过 list_entries 查询密码项 id')
  }

  const setTextInPage = (opts: Record<string, unknown>): string => `(() => {
    ${COMMON_JS}
    const opts = ${JSON.stringify(opts)};
    const m = topModal();
    const scopeRoot = m || document;
    let el = null;
    if (opts.ref) { try { el = scopeRoot.querySelector(opts.ref); } catch (e) {} }
    if (!el && opts.testid) el = scopeRoot.querySelector('[data-testid="' + String(opts.testid).replace(/"/g, '') + '"]');
    if (!el && opts.selector) { try { el = scopeRoot.querySelector(opts.selector); } catch (e) { return { ok: false, code: 'INVALID_SELECTOR', message: String(e.message) }; } }
    if (!el && opts.label) {
      const target = norm(opts.label);
      const labelAliases = {
        title: '标题', '标题': '标题', account: '账号', '账号': '账号', password: '密码', '密码': '密码',
        secondaryPassword: '二级密码', secondary_password: '二级密码', '二级密码': '二级密码',
        url: '官网', '官网': '官网', note: '备注', '备注': '备注', categoryId: '所属分类', '所属分类': '所属分类',
      };
      const mapped = labelAliases[target] || target;
      const labels = [...scopeRoot.querySelectorAll('label')];
      const lab = labels.find((l) => norm([...l.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('')) === mapped)
        || labels.find((l) => norm([...l.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('')).startsWith(target));
      if (lab) el = lab.querySelector('input, textarea, select');
      if (!el) el = [...scopeRoot.querySelectorAll('input, textarea')].find((i) => (i.getAttribute('placeholder') || '').includes(target)) || null;
    }
    if (!el) {
      if (m) {
        const ge = modalGuardError();
        return { ok: false, code: 'ELEMENT_NOT_FOUND', message: '在当前打开的弹窗「' + modalTitles().join('、') + '」内找不到输入项', hint: ge.hint };
      }
      return { ok: false, code: 'ELEMENT_NOT_FOUND', message: '找不到目标输入框（label/testid/ref/placeholder 均未匹配）', hint: '先调用 GET /agent/state 查看当前打开的页面、弹窗和 tree 列表' };
    }
    if (m && !m.contains(el)) return modalGuardError();
    if (!visible(el)) return { ok: false, code: 'ELEMENT_NOT_VISIBLE', message: '输入框当前不可见' };
    if (el.disabled) return { ok: false, code: 'ELEMENT_DISABLED', message: '输入框被禁用' };
    setNativeValue(el, opts.value == null ? '' : opts.value);
    return { ok: true, field: labelAliasesName(el), value_length: String(el.value || '').length, is_password: isPwInput(el) };
    function labelAliasesName(elm) {
      const l = elm.closest && elm.closest('label');
      if (!l) return elm.getAttribute('placeholder') || elm.getAttribute('data-testid') || elm.tagName;
      return norm([...l.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(''));
    }
  })()`

  const closeTopModalInPage = async (): Promise<{ closed: boolean; remaining: number; closed_title: string | null }> => {
    return (await runInPage(`(async () => {
      ${COMMON_JS}
      const m = topModal();
      if (!m) return { closed: false, remaining: 0, closed_title: null };
      const title = norm((m.querySelector('h3') || {}).innerText || '弹窗');
      dispatchEsc();
      await sleep(90);
      return { closed: !allModals().some((x) => x === m), remaining: allModals().length, closed_title: title };
    })()`)) as { closed: boolean; remaining: number; closed_title: string | null }
  }

  const spec = (
    id: string,
    title: string,
    category: string,
    level: 'safe' | 'normal' | 'danger',
    params: ParamSpec[],
    run: ActionEntry['run'],
    extra: Partial<ActionSpec> = {},
  ): ActionEntry => ({
    id,
    title,
    category,
    level,
    danger: level === 'danger',
    params,
    ...extra,
    run,
  })

  const pStr = (name: string, required = false, description?: string, def?: string): ParamSpec => ({
    name,
    type: 'string',
    ...(required ? { required: true } : {}),
    ...(description ? { description } : {}),
    ...(def !== undefined ? { default: def } : {}),
  })
  const pBool = (name: string, def?: boolean, description?: string): ParamSpec => ({
    name,
    type: 'boolean',
    ...(def !== undefined ? { default: def } : {}),
    ...(description ? { description } : {}),
  })

  const entries: ActionEntry[] = [
    /* ---------- 弹层与全局 UI（响应用户「弹窗不关卡死」反馈的核心动作） ---------- */
    spec(
      'close_top_modal',
      '关闭最上层弹窗',
      '弹窗管理',
      'safe',
      [],
      async () => closeTopModalInPage(),
      { recordable: false },
    ),
    spec(
      'close_all_modals',
      '关闭全部弹窗',
      '弹窗管理',
      'normal',
      [],
      async () => {
        const steps = await closeAllModalsInternal()
        return { closed: true, steps, remaining_modals: 0 }
      },
      { recordable: false },
    ),
    spec(
      'reset_ui',
      '界面复位（关净弹窗+清空搜索+关闭详情）',
      '调试辅助',
      'normal',
      [],
      async () => {
        await closeAllModalsInternal()
        await runInPage(`(async () => {
          ${COMMON_JS}
          const s = document.querySelector('.search input');
          if (s && s.value) setNativeValue(s, '');
          dispatchEsc();
          await sleep(100);
          return true;
        })()`)
        return { ok: true, message: '已关闭全部弹窗、清空搜索并复位详情面板' }
      },
      { recordable: false },
    ),
    spec('open_settings', '打开设置弹层（在库内时自动先回首页再打开）', '导航', 'normal', [pBool('force', false, '已有弹窗时是否先关闭再打开')], async (p) => {
      await ensureNoModalUnlessForce(p.force)
      await runInPage(`(async () => {
        ${COMMON_JS}
        if (!document.querySelector('button.gear[title="设置"]')) {
          const back = [...document.querySelectorAll('.side button')].find((b) => norm(b.innerText).includes('锁定') || norm(b.innerText).includes('返回'));
          if (back) { back.click(); await sleep(250); }
        }
        return true;
      })()`)
      await doUiClick({ selector: 'button.gear[title="设置"]' }, true).catch(() => doUiClick({ text: '设置', exact: true }))
      return requireModalOpened('设置')
    }),
    spec('open_trash', '打开回收站（可传 vault_id / name 跨页面直接进入指定库的回收站）', '回收站', 'normal', [
      pStr('vault_id', false, '目标保险库 ID（不传则打开当前所在库的回收站）'),
      pStr('entry_password', false, '进入密码门禁（如有开启，审计自动脱敏）'),
    ], async (p) => {
      await ensureNoModalUnlessForce(false)
      if (p.vault_id) {
        await navigateToVaultInternal(String(p.vault_id), typeof p.entry_password === 'string' ? p.entry_password : undefined)
      }
      await doUiClick({ testid: 'open-trash' })
      return requireModalOpened('打开回收站')
    }),
    spec('open_new_vault', '打开新建保险库弹层', '保险库', 'normal', [pBool('force')], async (p) => {
      await ensureNoModalUnlessForce(p.force)
      await doUiClick({ selector: 'button.vault-new' }, true).catch(() => doUiClick({ text: '新建保险库' }, true))
      return requireModalOpened('打开新建保险库弹层')
    }),
    spec('open_new_category', '打开新建分类弹层', '分类', 'normal', [pBool('force')], async (p) => {
      await ensureNoModalUnlessForce(p.force)
      await doUiClick({ selector: 'button[title="新建分类"]' }, true)
      return requireModalOpened('打开新建分类弹层')
    }),
    spec('open_edit_category', '打开分类编辑/排序弹层', '分类', 'normal', [
      { name: 'category_id', type: 'string' },
    ], async (p) => {
      const cid = String(p.category_id)
      const r = (await runInPage(`(async () => {
        ${COMMON_JS}
        const cat = document.querySelector('.cat[data-cat-id="' + ${JSON.stringify(cid)} + '"]');
        if (!cat) return { ok: false, message: '找不到分类：' + ${JSON.stringify(cid)} };
        const btn = cat.querySelector('.cat-edit');
        if (btn) btn.click(); else cat.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        await sleep(100);
        return { ok: true, clicked: btn ? 'cat-edit' : 'hover' };
      })()`)) as { ok: boolean; message?: string }
      if (!r.ok) throw new AgentError('ELEMENT_NOT_FOUND', r.message || '打开分类编辑失败')
      return r
    }),
    spec('open_new_entry', '打开新建密码项弹层（可传 vault_id 先进入指定库再打开）', '密码项', 'normal', [
      pBool('force', false, '已有弹窗时是否先关闭再打开'),
      pStr('vault_id', false, '目标保险库 ID（不传则在当前库打开）'),
      pStr('entry_password', false, '进入密码门禁（如有开启，审计自动脱敏）'),
    ], async (p) => {
      await ensureNoModalUnlessForce(p.force)
      if (p.vault_id) {
        await navigateToVaultInternal(String(p.vault_id), typeof p.entry_password === 'string' ? p.entry_password : undefined)
      }
      await doUiClick({ selector: 'button[title="新建密码项"]' }, true).catch(() => doUiClick({ text: '新建密码项' }, true))
      return requireModalOpened('打开新建密码项弹层')
    }),
    spec('open_edit_entry', '打开当前/指定密码项编辑弹层', '密码项', 'normal', [
      { name: 'entry_id', type: 'string', required: false },
      pBool('force'),
    ], async (p) => {
      await ensureNoModalUnlessForce(p.force)
      if (p.entry_id) await doUiClick({ selector: `.item[data-entry-id="${String(p.entry_id)}"]` })
      const r = (await runInPage(`(async () => {
        ${COMMON_JS}
        const btns = [...document.querySelectorAll('.detail button')].filter(visible);
        const edit = btns.find((b) => norm(b.innerText) === '编辑' || /编辑/.test(b.getAttribute('title') || ''));
        if (edit) { edit.click(); await sleep(120); return { ok: true }; }
        return { ok: false };
      })()`)) as { ok: boolean }
      if (!r.ok) throw new AgentError('ELEMENT_NOT_FOUND', '找不到详情区「编辑」按钮', '确认已在右侧选中一个密码项')
      return { ok: true, modal: '编辑密码项' }
    }),
    spec('open_sync_drawer', '展开右侧附近设备抽屉', '同步与设备', 'normal', [], async () =>
      doUiClick({ selector: 'button.edge-tab' }, true),
    ),
    spec('close_sync_drawer', '收起右侧附近设备抽屉', '同步与设备', 'normal', [], async () =>
      doUiClick({ selector: '.scan-drawer button[title="收起"]' }, true),
    ),
    spec('open_sync_help', '打开「附近的设备 ?」帮助弹窗', '同步与设备', 'normal', [pBool('force')], async (p) => {
      await ensureNoModalUnlessForce(p.force)
      await doUiClick({ selector: 'button.edge-tab' }, true)
      await new Promise((r) => setTimeout(r, 200))
      return doUiClick({ selector: '.scan-drawer .q-btn' }, true)
    }),
    spec('goto_home', '返回保险库首页', '导航', 'normal', [], async () => {
      const m = (await runInPage(`(() => { ${COMMON_JS} return allModals().length; })()`)) as number
      if (m > 0) throw new AgentError('MODAL_BLOCKING', '有弹窗未关闭，无法返回首页', '先调用 close_all_modals')
      const r = (await runInPage(`(async () => {
        ${COMMON_JS}
        if (!document.querySelector('.vault-body')) return { ok: true, page: 'home', already: true };
        const lockBtn = [...document.querySelectorAll('.side .side-btn')].find((b) => norm(b.innerText).includes('锁定'));
        if (lockBtn) { lockBtn.click(); await sleep(180); return { ok: true, page: document.querySelector('.vault-body') ? 'vault' : 'home' }; }
        return { ok: false };
      })()`)) as Record<string, unknown>
      if (!r.ok) throw new AgentError('ELEMENT_NOT_FOUND', '返回首页按钮未找到')
      return r
    }),
    spec('open_vault', '打开指定保险库（自动从其他库回首页点目标卡，支持 name/vault_id 与进入密码门禁）', '导航', 'normal', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'name', type: 'string', required: false, description: '保险库名称（与 vault_id 二选一）' },
      pStr('entry_password', false, '若开启了进入密码门禁，可在此传入（审计自动脱敏）'),
      pBool('force', false, '为 true 时先关闭所有未关弹窗再进入目标库'),
    ], async (p) => {
      let vid = typeof p.vault_id === 'string' && p.vault_id ? p.vault_id : ''
      if (!vid && p.name) {
        const found = service.listVaults().find((v) => v.name === p.name || v.name.toLowerCase() === String(p.name).toLowerCase())
        if (!found) throw new AgentError('ELEMENT_NOT_FOUND', `找不到名为「${p.name}」的保险库`)
        vid = found.id
      }
      if (!vid) throw new AgentError('INVALID_PARAMS', 'open_vault 需要 vault_id 或 name 参数')
      return navigateToVaultInternal(vid, typeof p.entry_password === 'string' ? p.entry_password : undefined, p.force === true)
    }),
    spec('unlock', '填写进入密码门禁并点击进入', '导航', 'normal', [pStr('password', true, '进入密码（审计自动脱敏）')], async (p) => {
      const fill = (await runInPage(setTextInPage({ label: '进入密码', value: p.password }))) as { ok: boolean; message?: string; code?: string }
      if (!fill.ok) throw new AgentError(fill.code || 'ELEMENT_NOT_FOUND', fill.message || '未找到进入密码输入框', '先通过 open_vault 触发密码门禁弹窗')
      return doUiClick({ text: '进入', exact: true })
    }),

    /* ---------- 导航、搜索、排序、列表选择 ---------- */
    spec('select_category', '选择左侧分类', '分类', 'normal', [
      { name: 'category_id', type: 'string', required: false },
      { name: 'name', type: 'string', required: false },
    ], async (p) => {
      if (p.category_id) return doUiClick({ selector: `.cat[data-cat-id="${String(p.category_id)}"]` })
      if (p.name) {
        const ok = (await runInPage(`(() => {
          ${COMMON_JS}
          const el = [...document.querySelectorAll('.cat')].find((c) => norm((c.querySelector('.c-name') || {}).innerText) === norm(${JSON.stringify(p.name)}));
          if (!el) return false; el.click(); return true;
        })()`)) as boolean
        if (!ok) throw new AgentError('ELEMENT_NOT_FOUND', `找不到分类：${p.name}`)
        return { ok: true, selected: p.name }
      }
      throw new AgentError('INVALID_PARAMS', 'select_category 需要 category_id 或 name')
    }),
    spec('select_entry', '选中右侧密码项并打开详情', '密码项', 'normal', [
      { name: 'entry_id', type: 'string', required: false },
      { name: 'title', type: 'string', required: false },
    ], async (p) => {
      if (p.entry_id) return doUiClick({ selector: `.item[data-entry-id="${String(p.entry_id)}"]` })
      if (p.title) {
        const ok = (await runInPage(`(() => {
          ${COMMON_JS}
          const el = [...document.querySelectorAll('.item')].find((c) => norm((c.querySelector('b') || {}).innerText) === norm(${JSON.stringify(p.title)}));
          if (!el) return false; el.click(); return true;
        })()`)) as boolean
        if (!ok) throw new AgentError('ELEMENT_NOT_FOUND', `列表里找不到标题为「${p.title}」的密码项（注意是否被搜索词过滤或不在当前分类）`)
        return { ok: true, selected: p.title }
      }
      throw new AgentError('INVALID_PARAMS', 'select_entry 需要 entry_id 或 title')
    }),
    spec('search_entries', '搜索密码项（输入关键词跨全部分类）', '搜索', 'normal', [pStr('query', false, '关键词；空字符串清空搜索', '')], async (p) => {
      const r = (await runInPage(setTextInPage({ selector: '.search input', value: String(p.query ?? '') }))) as { ok: boolean }
      if (!r.ok) throw new AgentError('NOT_ON_PAGE', '当前页面没有搜索框（搜索在保险库详情页）')
      await new Promise((r) => setTimeout(r, 100))
      return { ok: true, query: String(p.query ?? '') }
    }),
    spec('toggle_sort', '切换排序方式（更新时间 ↔ 标题）', '列表', 'normal', [], async () => doUiClick({ testid: 'sort-toggle' })),
    spec('toggle_password', '显示/隐藏详情或弹窗中的密码掩码', '密码项', 'normal', [
      { name: 'field', type: 'string', enum: ['password', 'secondaryPassword'], default: 'password' },
    ], async (p) => {
      const tid = p.field === 'secondaryPassword' ? 'toggle-password2' : 'toggle-password'
      const tip = p.field === 'secondaryPassword' ? '显示 / 隐藏二级密码' : '显示 / 隐藏密码'
      const r = (await runInPage(`(async () => {
        ${COMMON_JS}
        const m = topModal();
        const root = m || document;
        const target = root.querySelector('[data-testid="${tid}"]') || root.querySelector('button[title="${tip}"]');
        if (!target) return { ok: false, message: '当前未选中密码项或弹窗内无显隐按钮' };
        target.click();
        await sleep(60);
        return { ok: true, title_now: target.getAttribute('title') };
      })()`)) as { ok: boolean; message?: string; title_now?: string }
      if (!r.ok) throw new AgentError('ELEMENT_NOT_FOUND', r.message || '显隐按钮未找到')
      return r
    }),
    spec('copy_field', '点击详情字段后的复制按钮（走 30 秒自动清剪贴板逻辑）', '剪贴板', 'normal', [
      { name: 'field', type: 'string', required: true, enum: ['account', 'password', 'secondaryPassword', 'url', 'note', 'title'] },
    ], async (p) => {
      const map: Record<string, string> = {
        account: 'copy-account',
        password: 'copy-password',
        secondaryPassword: 'copy-secondary',
        url: 'copy-url',
        note: 'copy-note',
        title: 'copy-account',
      }
      if (p.field === 'title') {
        const r = (await runInPage(`(async () => {
          ${COMMON_JS}
          const lab = [...document.querySelectorAll('.detail .row')].find((x) => norm((x.querySelector('.lab') || {}).innerText) === '标题');
          const btn = lab && lab.querySelector('button[title="复制标题"]');
          if (btn) { btn.click(); await sleep(60); return { ok: true, copied_field: 'title' }; }
          return { ok: false, message: '标题复制按钮未找到' };
        })()`)) as { ok: boolean; message?: string }
        if (!r.ok) throw new AgentError('ELEMENT_NOT_FOUND', r.message || '未找到')
        return r
      }
      return doUiClick({ testid: map[p.field as string] })
    }),
    spec('jump_url', '点击官网「跳转」按钮（协议白名单 + openExternal）', '密码项', 'normal', [
      { name: 'url', type: 'string', required: false, description: '不传则点当前选中条目的跳转按钮' },
    ], async (p) => {
      if (p.url) {
        const r = await openExternalSafe(String(p.url))
        notifyUi()
        return { ok: r.ok, url: p.url, detail: r }
      }
      return doUiClick({ testid: 'jump-url' })
    }),
    spec('press_key', '发送键盘快捷键（如 Escape、Ctrl+K、Ctrl+N、Enter）', '通用交互', 'normal', [
      pStr('key', true, '按键名，例如 Escape / k / n / Enter'),
      pBool('ctrl'),
      pBool('shift'),
      pBool('alt'),
    ], async (p) => {
      return runInPage(`(async () => {
        ${COMMON_JS}
        const opts = ${JSON.stringify(p)};
        const rawKey = String(opts.key);
        const isLetter = rawKey.length === 1;
        const outKey = isLetter ? rawKey.toLowerCase() : rawKey;
        const init = {
          key: outKey,
          code: isLetter ? 'Key' + rawKey.toUpperCase() : rawKey,
          ctrlKey: Boolean(opts.ctrl),
          shiftKey: Boolean(opts.shift),
          altKey: Boolean(opts.alt),
          bubbles: true,
          cancelable: true,
        };
        window.dispatchEvent(new KeyboardEvent('keydown', init));
        if (document.activeElement && document.activeElement !== document.body) {
          document.activeElement.dispatchEvent(new KeyboardEvent('keydown', init));
        }
        await sleep(80);
        return { ok: true, dispatched: outKey };
      })()`)
    }),

    /* ---------- 通用控件交互（全部带弹窗遮挡保护） ---------- */
    spec('click_control', '按 testid / ref / selector / text 点击界面控件（带弹窗遮挡保护）', '通用交互', 'normal', [
      { name: 'testid', type: 'string', required: false },
      { name: 'ref', type: 'string', required: false },
      { name: 'selector', type: 'string', required: false },
      { name: 'text', type: 'string', required: false },
      pBool('exact', false),
    ], async (p) => {
      if (!p.testid && !p.ref && !p.selector && !p.text) {
        throw new AgentError('INVALID_PARAMS', 'click_control 至少需要 testid / ref / selector / text 之一')
      }
      return doUiClick(p)
    }),
    spec('set_text', '填写输入框/下拉框（触发真实 React input/change 事件，带弹窗保护）', '通用交互', 'normal', [
      pStr('label', false, 'label 文字或标准字段名（title/account/password/url/note/二级密码等）'),
      { name: 'value', type: 'string', required: true },
      { name: 'testid', type: 'string', required: false },
      { name: 'ref', type: 'string', required: false },
      { name: 'selector', type: 'string', required: false },
    ], async (p) => {
      const r = (await runInPage(setTextInPage(p))) as Record<string, unknown>
      if (!r.ok) throw new AgentError(String(r.code || 'SET_TEXT_FAILED'), String(r.message), r.hint ? String(r.hint) : undefined)
      return r
    }),
    spec('fill_form', '批量填写当前弹窗/页面的多个字段（字段间自动节流防 React 同批覆盖）', '通用交互', 'normal', [
      { name: 'fields', type: 'object', required: true, description: '如 {"title":"GitHub","account":"me","password":"..."}' },
      { name: 'field_interval_ms', type: 'number', required: false, description: '字段之间缓冲毫秒数，最小 10ms（默认 25ms）' },
    ], async (p) => {
      const fields = p.fields as Record<string, unknown>
      const intervalMs = Math.max(10, Math.min(1000, Number(p.field_interval_ms) || 25))
      const results: Record<string, unknown> = {}
      let idx = 0
      for (const [k, v] of Object.entries(fields)) {
        if (idx > 0) await new Promise((r) => setTimeout(r, intervalMs))
        const r = (await runInPage(setTextInPage({ label: k, value: v }))) as Record<string, unknown>
        if (!r.ok) throw new AgentError(String(r.code || 'ELEMENT_NOT_FOUND'), `填写字段「${k}」失败：` + String(r.message), r.hint ? String(r.hint) : undefined)
        results[k] = { ok: true, value_length: r.value_length }
        idx++
      }
      await new Promise((r) => setTimeout(r, Math.max(10, intervalMs)))
      return { ok: true, filled: Object.keys(results), details: results, field_interval_ms: intervalMs }
    }),
    spec('submit_form', '提交当前打开的表单弹窗（点击真实「保存/创建/进入」主按钮，严格核对弹窗已关闭）', '通用交互', 'normal', [], async () => {
      const r = (await runInPage(`(async () => {
        ${COMMON_JS}
        const m = topModal();
        if (!m) return { ok: false, code: 'NO_OPEN_MODAL', message: '当前没有打开的表单弹窗', hint: '先调用 open_new_entry / open_new_vault / open_new_category' };
        const before = allModals().length;
        const titleBefore = modalTitles().slice(-1)[0];
        const btn = m.querySelector('[data-testid="save-entry"], [data-testid="save-vault"]')
          || [...m.querySelectorAll('.sheet-foot button')].find((b) => b.classList.contains('primary') && !b.disabled);
        if (!btn) return { ok: false, code: 'ELEMENT_NOT_FOUND', message: '当前弹窗找不到主提交按钮' };
        btn.click();
        await sleep(280);
        const after = allModals().length;
        const t = toastText();
        const closed = after < before;
        return {
          ok: closed,
          submitted: titleBefore,
          modal_closed: closed,
          toast: t,
          error: closed ? undefined : { code: 'FORM_NOT_CLOSED', message: t || '点击提交后弹窗仍未关闭，可能校验未通过', hint: '查看当前弹窗 form 字段或 toast 内容修正后重试，或调用 close_top_modal 放弃' },
        };
      })()`)) as Record<string, unknown> & { error?: { code: string; message: string; hint?: string } }
      if (r.error) throw new AgentError(r.error.code, r.error.message, r.error.hint)
      return r
    }),
    spec('press_button_in_modal', '点击指定弹窗底部按钮（如「取消」「上移」「清空回收站」）', '弹窗管理', 'normal', [
      pStr('text', true, '按钮文字，如 取消 / 确定 / 上移 / 下移 / 恢复 / 彻底删除'),
    ], async (p) => {
      const r = (await runInPage(`(async () => {
        ${COMMON_JS}
        const m = topModal();
        if (!m) return { ok: false, code: 'NO_OPEN_MODAL', message: '当前没有打开的弹窗' };
        const btn = [...m.querySelectorAll('button')].find((b) => visible(b) && norm(b.innerText) === norm(${JSON.stringify(p.text)}));
        if (!btn) return { ok: false, code: 'ELEMENT_NOT_FOUND', message: '弹窗内找不到文字为「${String(p.text).replace(/"/g, '')}」的按钮' };
        btn.click();
        await sleep(100);
        return { ok: true, clicked: norm(btn.innerText), modal_count: allModals().length };
      })()`)) as Record<string, unknown>
      if (!r.ok) throw new AgentError(String(r.code || 'CLICK_FAILED'), String(r.message))
      return r
    }),

    /* ---------- 保险库 CRUD（与按钮共用 VaultService 同一实现） ---------- */
    spec('list_vaults', '列出所有保险库（含密码项数量）', '保险库', 'safe', [], async () => service.listVaultSummaries()),
    spec('create_vault', '新建保险库', '保险库', 'normal', [
      pStr('name', true),
      { name: 'color', type: 'string', required: false },
      { name: 'avatar', type: 'string', required: false },
    ], async (p) => {
      const v = service.createVault({ name: String(p.name), ...(p.color !== undefined ? { color: String(p.color) } : {}), ...(p.avatar !== undefined ? { avatar: String(p.avatar) } : {}) })
      notifyUi()
      return v
    }),
    spec('update_vault', '重命名/修改保险库颜色或头像', '保险库', 'normal', [
      { name: 'vault_id', type: 'string', required: true },
      { name: 'name', type: 'string', required: false },
      { name: 'color', type: 'string', required: false },
      { name: 'avatar', type: 'string', required: false },
    ], async (p) => {
      const patch: { name?: string; color?: string; avatar?: string } = {}
      if (p.name !== undefined) patch.name = String(p.name)
      if (p.color !== undefined) patch.color = String(p.color)
      if (p.avatar !== undefined) patch.avatar = String(p.avatar)
      const r = service.updateVault(String(p.vault_id), patch)
      notifyUi()
      return r
    }),
    spec('delete_vault', '删除保险库（不可恢复）', '保险库', 'danger', [{ name: 'vault_id', type: 'string', required: true }], async (p) => {
      service.deleteVault(String(p.vault_id))
      notifyUi()
      return { deleted: true, vault_id: p.vault_id }
    }),
    spec('export_vault', '导出保险库为 squirrel-vault-export 包（可选写入 JSON 文件）', '保险库', 'safe', [
      { name: 'vault_id', type: 'string', required: true },
      { name: 'file_path', type: 'string', required: false, description: '可选：写入此绝对路径 .json 文件' },
    ], async (p) => {
      const pkg = service.exportVault(String(p.vault_id))
      if (p.file_path) {
        const fp = path.resolve(String(p.file_path))
        fs.mkdirSync(path.dirname(fp), { recursive: true })
        fs.writeFileSync(fp, JSON.stringify(pkg, null, 2), 'utf8')
        return { ok: true, file_path: fp, bytes: fs.statSync(fp).size }
      }
      return pkg
    }),
    spec('import_vault', '从导出包对象或 JSON 文件合并导入保险库', '保险库', 'normal', [
      { name: 'file_path', type: 'string', required: false },
      { name: 'package', type: 'object', required: false },
      { name: 'target_vault_id', type: 'string', required: false, description: '可选：显式指定合并进本机哪个目标库' },
    ], async (p) => {
      let pkg: unknown = p.package
      if (!pkg && p.file_path) {
        const fp = path.resolve(String(p.file_path))
        pkg = JSON.parse(fs.readFileSync(fp, 'utf8'))
      }
      if (!pkg) throw new AgentError('INVALID_PARAMS', 'import_vault 需要 package 对象或 file_path')
      const r = service.importVaultPackage(pkg, p.target_vault_id ? String(p.target_vault_id) : undefined)
      notifyUi()
      return r
    }),

    /* ---------- 分类 CRUD ---------- */
    spec('list_categories', '列出保险库分类', '分类', 'safe', [{ name: 'vault_id', type: 'string', required: true }], async (p) =>
      service.listCategories(String(p.vault_id)),
    ),
    spec('create_category', '新建分类', '分类', 'normal', [
      { name: 'vault_id', type: 'string', required: false },
      pStr('name', true),
      { name: 'sort_order', type: 'number', required: false },
    ], async (p) => {
      const vid = pickVaultId(p)
      const c = service.createCategory(vid, {
        name: String(p.name),
        ...(p.sort_order !== undefined ? { sortOrder: Number(p.sort_order) } : {}),
      })
      notifyUi()
      return c
    }),
    spec('update_category', '重命名或调整分类排序值', '分类', 'normal', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'category_id', type: 'string', required: true },
      { name: 'name', type: 'string', required: false },
      { name: 'sort_order', type: 'number', required: false },
    ], async (p) => {
      const vid = pickVaultId(p)
      const patch: { name?: string; sortOrder?: number } = {}
      if (p.name !== undefined) patch.name = String(p.name)
      if (p.sort_order !== undefined) patch.sortOrder = Number(p.sort_order)
      const r = service.updateCategory(vid, String(p.category_id), patch)
      notifyUi()
      return r
    }),
    spec('move_category', '分类上移/下移（与弹层「上移/下移」同一排序规则）', '分类', 'normal', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'category_id', type: 'string', required: true },
      { name: 'direction', type: 'string', required: true, enum: ['up', 'down'] },
    ], async (p) => {
      const vid = pickVaultId(p)
      const cats = service.listCategories(vid).sort((a, b) => a.sortOrder - b.sortOrder)
      const idx = cats.findIndex((c) => c.id === String(p.category_id))
      if (idx < 0) throw new AgentError('not_found', '分类不存在')
      const nextIdx = idx + (p.direction === 'up' ? -1 : 1)
      if (nextIdx < 0 || nextIdx >= cats.length) return { ok: true, moved: false, message: '已在边界位置' }
      const arr = [...cats]
      const [moved] = arr.splice(idx, 1)
      arr.splice(nextIdx, 0, moved)
      for (let i = 0; i < arr.length; i++) {
        const order = (i + 1) * 10
        if (arr[i].sortOrder !== order) service.updateCategory(vid, arr[i].id, { sortOrder: order })
      }
      notifyUi()
      return { ok: true, moved: true, category_id: p.category_id, direction: p.direction }
    }),
    spec('delete_category', '删除分类（可指定密码项去向或连带删除）', '分类', 'danger', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'category_id', type: 'string', required: true },
      { name: 'move_entries_to', type: 'string', required: false },
      { name: 'with_entries', type: 'boolean', required: false, default: false },
    ], async (p) => {
      const vid = pickVaultId(p)
      service.deleteCategory(vid, String(p.category_id), {
        ...(p.move_entries_to !== undefined ? { moveEntriesTo: String(p.move_entries_to) } : {}),
        withEntries: p.with_entries === true,
      })
      notifyUi()
      return { deleted: true, category_id: p.category_id }
    }),

    /* ---------- 密码项与版本链 CRUD ---------- */
    spec('list_entries', '查询密码项列表（含敏感字段，仅在 token 鉴权后可用）', '密码项', 'safe', [
      { name: 'vault_id', type: 'string', required: true },
      { name: 'category_id', type: 'string', required: false },
      { name: 'query', type: 'string', required: false },
    ], async (p) =>
      service.listEntries(String(p.vault_id), {
        ...(p.category_id ? { categoryId: String(p.category_id) } : {}),
        ...(p.query ? { query: String(p.query) } : {}),
      }),
    ),
    spec('get_entry', '获取单个密码项详情', '密码项', 'safe', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'entry_id', type: 'string', required: true },
    ], async (p) => service.getEntry(pickVaultId(p), String(p.entry_id))),
    spec('create_entry', '新建密码项（走与按钮完全相同的 createEntry service）', '密码项', 'normal', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'category_id', type: 'string', required: false },
      pStr('title', true),
      { name: 'account', type: 'string', required: false },
      { name: 'password', type: 'string', required: false },
      { name: 'secondary_password', type: 'string', required: false },
      { name: 'url', type: 'string', required: false },
      { name: 'note', type: 'string', required: false },
      { name: 'avatar', type: 'string', required: false },
    ], async (p) => {
      const vid = pickVaultId(p)
      const input: EntryInput = {
        categoryId: pickCategoryId(vid, p),
        title: String(p.title),
        ...(p.account !== undefined ? { account: String(p.account) } : {}),
        ...(p.password !== undefined ? { password: String(p.password) } : {}),
        ...(p.secondary_password !== undefined ? { secondaryPassword: String(p.secondary_password) } : {}),
        ...(p.url !== undefined ? { url: String(p.url) } : {}),
        ...(p.note !== undefined ? { note: String(p.note) } : {}),
        ...(p.avatar !== undefined ? { avatar: String(p.avatar) } : {}),
      }
      const e = service.createEntry(vid, input, 'api')
      notifyUi()
      return e
    }),
    spec('update_entry', '编辑密码项（自动记录历史版本，与按钮一致）', '密码项', 'normal', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'entry_id', type: 'string', required: true },
      { name: 'category_id', type: 'string', required: false },
      { name: 'title', type: 'string', required: false },
      { name: 'account', type: 'string', required: false },
      { name: 'password', type: 'string', required: false },
      { name: 'secondary_password', type: 'string', required: false },
      { name: 'url', type: 'string', required: false },
      { name: 'note', type: 'string', required: false },
      { name: 'avatar', type: 'string', required: false },
    ], async (p) => {
      const vid = pickVaultId(p)
      const patch: EntryPatch = {}
      if (p.category_id !== undefined) patch.categoryId = String(p.category_id)
      if (p.title !== undefined) patch.title = String(p.title)
      if (p.account !== undefined) patch.account = String(p.account)
      if (p.password !== undefined) patch.password = String(p.password)
      if (p.secondary_password !== undefined) patch.secondaryPassword = String(p.secondary_password)
      if (p.url !== undefined) patch.url = String(p.url)
      if (p.note !== undefined) patch.note = String(p.note)
      if (p.avatar !== undefined) patch.avatar = String(p.avatar)
      const e = service.updateEntry(vid, String(p.entry_id), patch, 'api')
      notifyUi()
      return e
    }),
    spec('delete_entry', '删除密码项（移入回收站，可从回收站恢复）', '密码项', 'normal', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'entry_id', type: 'string', required: true },
    ], async (p) => {
      const vid = pickVaultId(p)
      service.deleteEntry(vid, String(p.entry_id))
      notifyUi()
      return { deleted: true, moved_to_trash: true, entry_id: p.entry_id }
    }),
    spec('batch_create_entries', '批量新建密码项（支持 skip/overwrite/create 冲突策略）', '密码项', 'normal', [
      { name: 'vault_id', type: 'string', required: true },
      { name: 'items', type: 'array', required: true },
      { name: 'on_duplicate', type: 'string', required: false, enum: ['skip', 'overwrite', 'create'], default: 'skip' },
    ], async (p) => {
      const onDup = (p.on_duplicate as 'skip' | 'overwrite' | 'create') || 'skip'
      const r = service.batchCreateEntries(String(p.vault_id), p.items as EntryInput[], onDup)
      notifyUi()
      return r
    }),
    spec('list_versions', '列出密码项历史版本链', '版本', 'safe', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'entry_id', type: 'string', required: true },
    ], async (p) => service.listVersions(pickVaultId(p), String(p.entry_id))),
    spec('restore_version', '回滚密码项到指定历史版本（追加 rollback 节点）', '版本', 'normal', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'entry_id', type: 'string', required: true },
      { name: 'version_id', type: 'string', required: true },
    ], async (p) => {
      const r = service.restoreVersion(pickVaultId(p), String(p.entry_id), String(p.version_id))
      notifyUi()
      return r
    }),
    spec('open_version_history', '打开历史版本预览弹层（点击详情下方版本链节点）', '版本', 'normal', [
      { name: 'seq', type: 'number', required: false, description: '版本序号 seq；不传则打开最早的非当前节点或唯一节点' },
    ], async (p) => {
      await ensureNoModalUnlessForce(false)
      const r = (await runInPage(`(async () => {
        ${COMMON_JS}
        const nodes = [...document.querySelectorAll('.chain button.node')].filter(visible);
        if (!nodes.length) return { ok: false, message: '详情页找不到历史版本链节点' };
        let target = null;
        if (${p.seq !== undefined ? Number(p.seq) : 'null'} !== null) {
          target = nodes.find((n) => norm((n.querySelector('.dot') || {}).innerText) === String(${p.seq !== undefined ? Number(p.seq) : 0})) || null;
        } else {
          target = nodes.find((n) => !n.classList.contains('cur')) || nodes[nodes.length - 1];
        }
        if (!target) return { ok: false, message: '找不到指定序号的历史版本节点' };
        target.click();
        await sleep(160);
        return { ok: true, modal: modalTitles().slice(-1)[0] || null };
      })()`)) as Record<string, unknown>
      if (!r.ok) throw new AgentError('ELEMENT_NOT_FOUND', String(r.message))
      return r
    }),

    /* ---------- 回收站 ---------- */
    spec('list_trash', '查看回收站列表', '回收站', 'safe', [{ name: 'vault_id', type: 'string', required: true }], async (p) =>
      service.listTrashedEntries(String(p.vault_id)),
    ),
    spec('restore_trash_entry', '从回收站恢复密码项', '回收站', 'normal', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'entry_id', type: 'string', required: true },
    ], async (p) => {
      const r = service.restoreTrashEntry(pickVaultId(p), String(p.entry_id))
      notifyUi()
      return r
    }),
    spec('purge_trash_entry', '彻底删除回收站中的密码项并清除版本链', '回收站', 'danger', [
      { name: 'vault_id', type: 'string', required: false },
      { name: 'entry_id', type: 'string', required: true },
    ], async (p) => {
      service.purgeTrashEntry(pickVaultId(p), String(p.entry_id))
      notifyUi()
      return { purged: true, entry_id: p.entry_id }
    }),
    spec('empty_trash', '清空回收站', '回收站', 'danger', [{ name: 'vault_id', type: 'string', required: true }], async (p) => {
      const removed = service.emptyTrash(String(p.vault_id))
      notifyUi()
      return { removed }
    }),

    /* ---------- 设置、头像、剪贴板 ---------- */
    spec('get_settings', '读取设置（不含进入密码明文，只返回是否启用）', '设置', 'safe', [], async () => {
      const s = service.getSettings()
      return { background: s.background, videoPath: s.videoPath ? '<configured>' : '', entry_password_enabled: Boolean(s.entryPassword), autoStart: s.autoStart }
    }),
    spec('save_settings', '保存设置（背景/进入密码/自启）', '设置', 'normal', [
      { name: 'background', type: 'string', required: false, enum: ['aurora', 'flow', 'nebula', 'video'] },
      { name: 'video_path', type: 'string', required: false },
      { name: 'entry_password', type: 'string', required: false },
      { name: 'auto_start', type: 'boolean', required: false },
    ], async (p) => {
      const patch: Partial<Settings> = {}
      if (p.background !== undefined) patch.background = p.background as Settings['background']
      if (p.video_path !== undefined) patch.videoPath = String(p.video_path)
      if (p.entry_password !== undefined) patch.entryPassword = String(p.entry_password)
      if (p.auto_start !== undefined) patch.autoStart = Boolean(p.auto_start)
      const s = saveSettingsWithLoginItem(service, patch)
      notifyUi()
      return { background: s.background, entry_password_enabled: Boolean(s.entryPassword), autoStart: s.autoStart }
    }),
    spec('set_background', '切换窗口背景（aurora=默认渐变/晨雾、flow=流光、nebula=星云、video=本地视频）', '设置', 'normal', [
      { name: 'background', type: 'string', required: true, enum: ['aurora', 'flow', 'nebula', 'video'], description: 'aurora=默认渐变、flow=流光、nebula=星云、video=本地视频' },
    ], async (p) => {
      const s = saveSettingsWithLoginItem(service, { background: p.background as Settings['background'] })
      notifyUi()
      return { background: s.background }
    }),
    spec('process_avatar', '头像裁剪 + 极限压缩（可选显式指定目标 vault/entry）', '头像', 'normal', [
      { name: 'logo', type: 'string', required: false },
      { name: 'image_base64', type: 'string', required: false },
      { name: 'target', type: 'string', required: false, enum: ['vault', 'entry'] },
      { name: 'vault_id', type: 'string', required: false },
      { name: 'entry_id', type: 'string', required: false },
      { name: 'crop_x', type: 'number', required: false, description: '水平裁剪位置比例 0~1（0=贴左、0.5=居中、1=贴右，默认 0.5）' },
      { name: 'crop_y', type: 'number', required: false, description: '垂直裁剪位置比例 0~1（0=贴上、0.5=居中、1=贴下，默认 0.5）' },
      { name: 'crop_size', type: 'number', required: false, description: '裁剪框边长占图片短边的比例 0.05~1（默认 1，非像素值）' },
    ], async (p) => {
      const r = applyAvatarProcess(service, {
        ...(p.logo !== undefined ? { logo: String(p.logo) } : {}),
        ...(p.image_base64 !== undefined ? { imageBase64: String(p.image_base64) } : {}),
        ...(p.target !== undefined ? { target: p.target as 'vault' | 'entry' } : {}),
        ...(p.vault_id !== undefined ? { vaultId: String(p.vault_id) } : {}),
        ...(p.entry_id !== undefined ? { entryId: String(p.entry_id) } : {}),
        ...(p.crop_x !== undefined ? { cropX: Number(p.crop_x) } : {}),
        ...(p.crop_y !== undefined ? { cropY: Number(p.crop_y) } : {}),
        ...(p.crop_size !== undefined ? { cropSize: Number(p.crop_size) } : {}),
      })
      notifyUi()
      const out: Record<string, unknown> = { ...r }
      if (typeof out.dataUri === 'string') out.dataUri = `<data_uri len=${out.dataUri.length}>` // 返回结果摘要避免 token 爆炸，avatar 字段保留给需要者时仍较短
      if (typeof out.avatar === 'string' && out.avatar.length > 300) out.avatar_length = out.avatar.length
      return out
    }),
    spec('read_clipboard', '读取系统剪贴板文本', '剪贴板', 'safe', [], async () => { const text = await readClipboard(); return { text, length: text.length } }, {
      recordable: false,
    }),
    spec('write_clipboard', '写入系统剪贴板（可选毫秒后自动清除）', '剪贴板', 'normal', [
      pStr('text', true),
      { name: 'auto_clear_ms', type: 'number', required: false, default: 30000 },
    ], async (p) => {
      const ms = p.auto_clear_ms === undefined ? 30000 : Number(p.auto_clear_ms)
      await writeClipboard(String(p.text), ms)
      return { ok: true, length: String(p.text).length, auto_clear_ms: ms }
    }),

    /* ---------- 附近设备与同步（与 SyncService 同一实例同一方法） ---------- */
    spec('get_sync_state', '读取同步会话状态与附近设备列表', '同步与设备', 'safe', [], async () => sync.getState()),
    spec('sync_connect', '连接附近设备（同点击「连接」按钮）', '同步与设备', 'normal', [{ name: 'device_id', type: 'string', required: true }], async (p) => ({
      ...sync.connect(String(p.device_id)),
      sync: sync.getState(),
    })),
    spec('sync_accept_pair', '接受配对请求', '同步与设备', 'normal', [], async () => {
      await Promise.resolve(sync.acceptPair())
      return { ok: true, sync: sync.getState() }
    }),
    spec('sync_reject_pair', '拒绝配对请求', '同步与设备', 'normal', [], async () => {
      await Promise.resolve(sync.rejectPair())
      return { ok: true, sync: sync.getState() }
    }),
    spec('sync_cancel', '取消/关闭当前同步会话', '同步与设备', 'normal', [], async () => {
      await Promise.resolve(sync.cancel())
      return { ok: true, sync: sync.getState() }
    }),
    spec('sync_rescan', '重新扫描附近设备', '同步与设备', 'normal', [], async () => {
      await Promise.resolve(sync.rescan())
      return { ok: true, sync: sync.getState() }
    }),
    spec('sync_action', '连接后执行同步方向：从电脑同步到手机(send)/从手机同步到电脑(receive)/双向(sync)', '同步与设备', 'normal', [
      { name: 'action', type: 'string', required: true, enum: ['send', 'receive', 'sync'] },
      { name: 'vault_id', type: 'string', required: false, description: 'send 为源库；receive 为合并进的本机目标库' },
    ], async (p) => ({
      ...sync.chooseAction(p.action as SyncAction, p.vault_id ? String(p.vault_id) : undefined),
      sync: sync.getState(),
    })),

    /* ---------- 窗口与生命周期 ---------- */
    spec('window_minimize', '最小化主窗口（不抢焦点）', '窗口', 'normal', [], async () => {
      await callRendererApi('winMinimize', [])
      return { ok: true, minimized: true }
    }),
    spec('window_toggle_maximize', '最大化 / 还原主窗口（与标题栏按钮同一处理）', '窗口', 'normal', [], async () => {
      await callRendererApi('winToggleMaximize', [])
      await new Promise((r) => setTimeout(r, 320))
      const w = mainWin()
      return { ok: true, bounds: w.getBounds() }
    }),
    spec('window_resize', '调整窗口尺寸（受 16:9 与最小尺寸约束）', '窗口', 'normal', [
      { name: 'width', type: 'number', required: true },
      { name: 'height', type: 'number', required: true },
    ], async (p) => {
      const w = mainWin()
      w.setSize(Math.round(Number(p.width)), Math.round(Number(p.height)))
      await new Promise((r) => setTimeout(r, 200))
      return { ok: true, bounds: w.getBounds() }
    }),
    spec('window_show_inactive', '显示窗口但不抢系统前台焦点', '窗口', 'normal', [], async () => {
      mainWin().showInactive()
      return { ok: true, visible: true, focused: mainWin().isFocused() }
    }),
    spec('window_hide', '隐藏窗口', '窗口', 'normal', [], async () => {
      mainWin().hide()
      return { ok: true, visible: false }
    }),
    spec('reload_window', '重新加载渲染页面（清空所有临时弹窗与状态）', '调试辅助', 'normal', [], async () => {
      mainWin().webContents.reload()
      await new Promise((r) => setTimeout(r, 1200))
      return { ok: true, reloaded: true }
    }, { recordable: false }),
    spec('quit_app', '退出整个应用进程', '窗口', 'danger', [], async () => {
      setTimeout(() => app.quit(), 100).unref()
      return { quitting: true }
    }),


    /* ---------- 高级调试（需 confirm） ---------- */
    spec('evaluate_js', '在渲染主线程执行任意 JS（危险，需 confirm:true）', '调试辅助', 'danger', [pStr('js', true)], async (p) => {
      const js = String(p.js)
      const value = await runInPage(js)
      return { result: value === undefined ? null : value }
    }, { recordable: false }),
  ]

  return entries
}



/* ===================== 截图与像素工具 ===================== */

function analyzeBitmap(img: NativeImage): {
  empty: boolean
  avgHex: string
  palette: Array<{ hex: string; ratio: number }>
} {
  const bmp = img.toBitmap()
  const pxCount = bmp.length / 4
  if (pxCount === 0) return { empty: true, avgHex: '#000000', palette: [] }
  const step = Math.max(4, Math.floor(pxCount / 12000) * 4)
  let rSum = 0
  let gSum = 0
  let bSum = 0
  let n = 0
  let minC = 255
  let maxC = 0
  const bins = new Map<number, number>()
  for (let i = 0; i + 2 < bmp.length; i += step) {
    const r = bmp[i + 2]
    const g = bmp[i + 1]
    const b = bmp[i]
    rSum += r
    gSum += g
    bSum += b
    n++
    if (r < minC) minC = r
    if (r > maxC) maxC = r
    if (g < minC) minC = g
    if (g > maxC) maxC = g
    if (b < minC) minC = b
    if (b > maxC) maxC = b
    const key = ((r >> 5) << 10) | ((g >> 5) << 5) | (b >> 5)
    bins.set(key, (bins.get(key) ?? 0) + 1)
  }
  const hex = (r: number, g: number, b: number) =>
    '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')
  const palette = [...bins.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([key, count]) => {
      const r = (((key >> 10) & 31) * 255) / 31
      const g = (((key >> 5) & 31) * 255) / 31
      const b = ((key & 31) * 255) / 31
      return { hex: hex(r, g, b), ratio: Number((count / n).toFixed(4)) }
    })
  return {
    empty: n > 0 && maxC - minC < 2,
    avgHex: hex(rSum / Math.max(1, n), gSum / Math.max(1, n), bSum / Math.max(1, n)),
    palette,
  }
}

function computeDiff(cur: Buffer, prev: Buffer, width: number, height: number): Record<string, unknown> {
  if (!prev.length || prev.length !== cur.length || width < 2 || height < 2) {
    return { compared: false, reason: '无同尺寸基准帧，已记录当前帧为基准', changed_ratio: 1 }
  }
  const total = width * height
  const stepPx = Math.max(1, Math.floor(total / 300000))
  let changed = 0
  let counted = 0
  let minX = width
  let minY = height
  let maxX = 0
  let maxY = 0
  for (let p = 0; p < total; p += stepPx) {
    const i = p * 4
    const dr = Math.abs(cur[i + 2] - prev[i + 2])
    const dg = Math.abs(cur[i + 1] - prev[i + 1])
    const db = Math.abs(cur[i] - prev[i])
    counted++
    if (dr > 24 || dg > 24 || db > 24) {
      changed++
      const x = p % width
      const y = Math.floor(p / width)
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  const ratio = counted ? changed / counted : 0
  return {
    compared: true,
    changed_ratio: Number(ratio.toFixed(5)),
    changed_sample_ratio: ratio > 0.0001,
    changed_region: changed > 0 ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null,
  }
}

function perceptualHash(img: NativeImage): string {
  const small = img.resize({ width: 8, height: 8, quality: 'best' })
  const bmp = small.toBitmap()
  const vals: number[] = []
  for (let i = 0; i < 64; i++) {
    const o = i * 4
    vals.push(0.299 * bmp[o + 2] + 0.587 * bmp[o + 1] + 0.114 * bmp[o])
  }
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length
  let bits = ''
  for (const v of vals) bits += v >= avg ? '1' : '0'
  let hex = ''
  for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4).padEnd(4, '0'), 2).toString(16)
  return hex
}

async function encodeWebpViaCanvas(win: BrowserWindow, pngDataUri: string, quality: number): Promise<Buffer> {
  const dataUrl = await win.webContents.executeJavaScript(
    `(async () => {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('图片解码失败')); img.src = ${JSON.stringify(pngDataUri)}; });
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return c.toDataURL('image/webp', ${Math.max(0.01, Math.min(1, quality / 100)).toFixed(3)});
    })()`,
    false,
  )
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/webp')) {
    throw new AgentError('capability_not_supported', '当前 Chromium 环境不支持 WebP 编码', '请使用 format=png 或 format=jpeg')
  }
  const buf = Buffer.from(dataUrl.slice('data:image/webp;base64,'.length), 'base64')
  if (buf.length < 16 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    throw new AgentError('EMPTY_FRAME', 'WebP 编码结果无效（非 RIFF/WEBP）')
  }
  return buf
}

/* ===================== 内嵌服务主体 ===================== */

export function startDebugBridge(deps: DebugBridgeDeps): DebugBridgeHandle {
  const token = process.env.SQUIRREL_DEBUG_TOKEN || crypto.randomBytes(24).toString('hex')
  const preferredPort = Number(process.env.SQUIRREL_DEBUG_PORT) > 0 ? Number(process.env.SQUIRREL_DEBUG_PORT) : 38474
  const userDataDir = app.getPath('userData')
  const discoveryFile = path.join(userDataDir, 'debug-bridge.json')
  const shotsDir = path.join(os.tmpdir(), 'squirrel-agent-shots')
  fs.mkdirSync(shotsDir, { recursive: true })

  const actionEntries = buildActionEntries(deps)
  const batchEntry: ActionEntry = {
    id: 'batch',
    title: '批量顺序执行多个语义动作（串行排队 + 每步最小 10ms 缓冲与界面稳定等待，防并发叠弹窗与狂闪）',
    category: '批量',
    level: 'normal',
    danger: false,
    recordable: false,
    params: [
      { name: 'actions', type: 'array', required: true, description: '[{action:"...", params:{...}}, ...]' },
      { name: 'stop_on_error', type: 'boolean', default: true },
      { name: 'confirm', type: 'boolean', default: false, description: '批量内危险动作的统一确认开关' },
      { name: 'settle_ms', type: 'number', required: false, description: '每个子动作完成后缓冲毫秒数（最小 10ms，默认 100ms）' },
      { name: 'wait_ready', type: 'boolean', default: true, description: '每步前是否等待加载完成与弹窗动画稳定（默认 true）' },
    ],
    run: async (p, ctx) => {
      const list = Array.isArray(p.actions) ? (p.actions as Array<{ action?: string; params?: Record<string, unknown> }>) : []
      if (!list.length || list.length > 100) throw new AgentError('INVALID_PARAMS', 'batch 的 actions 必须是 1~100 项的数组')
      const results: Array<Record<string, unknown>> = []
      const stopOnError = p.stop_on_error !== false
      const subSettleMs = Math.max(10, Math.min(5000, Number(p.settle_ms) || 100))
      const waitReady = p.wait_ready !== false
      for (let i = 0; i < list.length; i++) {
        if (ctx.signal.aborted) throw new AgentError('CANCELLED', `批量任务在第 ${i + 1} 步被取消`)
        const item = list[i] || {}
        const actionId = String(item.action || '')
        const subParams: Record<string, unknown> = { ...(item.params || {}) }
        if (p.confirm === true) subParams.confirm = true
        try {
          const subResult = await executeActionCore(actionId, subParams, ctx, true, { settleMs: subSettleMs, waitReady })
          results.push({ index: i, action: actionId, ok: true, result: subResult })
        } catch (e) {
          const err = toAgentError(e)
          results.push({ index: i, action: actionId, ok: false, error: err })
          if (stopOnError) break
        }
      }
      const okAll = results.every((r) => r.ok === true)
      return { ok: okAll, completed: results.length, total: list.length, settle_ms: subSettleMs, results }
    },
  }
  actionEntries.push(batchEntry)
  const actionMap = new Map(actionEntries.map((a) => [a.id, a]))

  const specsForManifest = (): ActionSpec[] =>
    actionEntries.map(({ run: _run, ...rest }) => rest)

  let stateVersion = 1
  let activeRunningCount = 0
  const tasks = new Map<string, TaskRecord>()
  const auditLog: Array<Record<string, unknown>> = []
  const logRing: Array<{ ts: number; level: string; message: string; line?: number; source?: string }> = []
  const sseClients = new Set<ServerResponse>()
  let lastDomSignature = ''
  let lastModalCount = -1
  let lastFrame: { bmp: Buffer; width: number; height: number } | null = null

  let recording = false
  const recordedSteps: Array<{ action: string; params: Record<string, unknown> }> = []

  const pushLog = (level: string, message: string, line?: number, source?: string) => {
    const clean = String(message).slice(0, 500)
    logRing.push({ ts: Date.now(), level, message: clean, ...(line !== undefined ? { line } : {}), ...(source ? { source } : {}) })
    if (logRing.length > 300) logRing.shift()
  }

  const broadcastSse = (event: string, payload: unknown) => {
    const chunk = `event: ${event}\ndata: ${JSON.stringify({ protocol_version: PROTOCOL_VERSION, ts: Date.now(), ...(payload as Record<string, unknown>) })}\n\n`
    for (const res of sseClients) {
      try {
        res.write(chunk)
      } catch {
        sseClients.delete(res)
      }
    }
  }

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

  const runInPage = async (script: string): Promise<unknown> => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win || win.isDestroyed()) throw new AgentError('NO_WINDOW', '没有可用窗口', undefined, 503)
    return win.webContents.executeJavaScript(script, false)
  }

  const getPageState = async (depth = 3, onlyVisible = true): Promise<Record<string, unknown>> => {
    const st = (await runInPage(stateInPageScript(depth, onlyVisible))) as Record<string, unknown>
    const syncState = deps.sync.getState()
    const settings = deps.service.getSettings()
    const win = BrowserWindow.getAllWindows()[0]
    let windowInfo: Record<string, unknown> = null as unknown as Record<string, unknown>
    if (win && !win.isDestroyed()) {
      const bounds = win.getBounds()
      const wa = (win.getParentWindow() ? win : null) ? bounds : bounds // 保持简洁，面积比较判断最大化
      void wa
      const displayArea = require('electron').screen?.getDisplayMatching?.(bounds)?.workArea
      windowInfo = {
        visible: win.isVisible(),
        focused: win.isFocused(),
        minimized: win.isMinimized(),
        maximized: win.isMaximized() || Boolean(displayArea && bounds.width >= displayArea.width - 8 && bounds.height >= displayArea.height - 8),
        bounds,
        opacity: win.getOpacity(),
      }
    }
    return {
      protocol_version: PROTOCOL_VERSION,
      ok: true,
      state_version: stateVersion,
      ...st,
      busy: activeRunningCount > 0,
      running_tasks: [...tasks.values()].filter((t) => t.status === 'queued' || t.status === 'running').length,
      sync: syncState,
      sync_phase: syncState.session?.phase ?? 'idle',
      settings: {
        background: settings.background,
        entry_password_enabled: Boolean(settings.entryPassword),
        auto_start: settings.autoStart,
      },
      api: (() => {
        try {
          return undefined
        } catch {
          return undefined
        }
      })(),
      window: windowInfo,
      instance_id: INSTANCE_ID,
      pid: process.pid,
      port: boundPort,
      url: boundUrl,
      memory_mb: Math.round(process.memoryUsage().rss / 1048576),
      last_error: logRing.filter((l) => l.level === 'error').slice(-1)[0] ?? null,
      errors: logRing.filter((l) => l.level === 'error').slice(-5),
    }
  }

  /* ---------- 参数校验与统一串行动作执行 ---------- */
  function validateParams(specEntry: ActionEntry, raw: Record<string, unknown>): Record<string, unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new AgentError('INVALID_PARAMS', 'params 必须是 JSON 对象', '例如 params: {}')
    }
    const params: Record<string, unknown> = { ...raw }
    for (const p of specEntry.params) {
      const v = params[p.name]
      if (v === undefined) {
        if (p.default !== undefined) params[p.name] = p.default
        else if (p.required) {
          throw new AgentError('INVALID_PARAMS', `缺少必填参数「${p.name}」（期望类型 ${p.type}）`, p.description || `请查看 GET /agent/manifest 中 ${specEntry.id} 的参数说明`)
        }
        continue
      }
      if (v === null && p.required) {
        throw new AgentError('INVALID_PARAMS', `必填参数「${p.name}」不能为 null`)
      }
      if (v === null) continue
      if (p.type === 'number') {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new AgentError('INVALID_PARAMS', `参数「${p.name}」类型错误：期望有限数字 number，收到 ${typeof v}`)
        }
      } else if (p.type === 'array') {
        if (!Array.isArray(v)) {
          throw new AgentError('INVALID_PARAMS', `参数「${p.name}」类型错误：期望 array，收到 ${typeof v}`)
        }
      } else if (p.type === 'object') {
        if (typeof v !== 'object' || Array.isArray(v)) {
          throw new AgentError('INVALID_PARAMS', `参数「${p.name}」类型错误：期望普通对象 object，收到 ${Array.isArray(v) ? 'array' : typeof v}`)
        }
      } else if (typeof v !== p.type) {
        throw new AgentError('INVALID_PARAMS', `参数「${p.name}」类型错误：期望 ${p.type}，收到 ${Array.isArray(v) ? 'array' : typeof v}`)
      }
      if (p.enum && typeof v === 'string' && !p.enum.includes(v)) {
        throw new AgentError('INVALID_PARAMS', `参数「${p.name}」取值不合法：${v}`, `可选枚举值：${p.enum.join(' / ')}`)
      }
    }
    return params
  }

  /* ---------- 全局动作节流与就绪等待层（所有入口共用同一串行队列，最小缓冲硬底线 10ms） ---------- */
  const MIN_ACTION_BUFFER_MS = 10
  const ACTION_GAP_MS = Math.max(MIN_ACTION_BUFFER_MS, Math.min(5000, Number(process.env.SQUIRREL_DEBUG_ACTION_GAP_MS) || 25))
  const DEFAULT_UI_SETTLE_MS = Math.max(MIN_ACTION_BUFFER_MS, Math.min(5000, Number(process.env.SQUIRREL_DEBUG_UI_SETTLE_MS) || 100))
  let lastActionEndAt = 0

  const clampBufferMs = (v: unknown, fallback: number): number => {
    const n = Number(v)
    if (!Number.isFinite(n)) return Math.max(MIN_ACTION_BUFFER_MS, fallback)
    return Math.max(MIN_ACTION_BUFFER_MS, Math.min(5000, Math.round(n)))
  }

  const sleepAbortable = async (ms: number, signal?: AbortSignal): Promise<void> => {
    let left = Math.max(0, ms)
    while (left > 0) {
      if (signal?.aborted) throw new AgentError('CANCELLED', '动作在缓冲等待中被取消')
      const slice = Math.min(left, 50)
      await sleep(slice)
      left -= slice
    }
  }

  const UI_ACTION_PREFIXES = ['open_', 'close_', 'select_', 'set_', 'click_', 'fill_', 'submit_', 'press_', 'copy_', 'toggle_', 'jump_', 'reset_', 'clear_']
  function isUiPacingAction(actionId: string, entry: ActionEntry): boolean {
    if (entry.category === '界面与弹窗' || entry.category === '通用交互' || entry.category === '导航') return true
    return UI_ACTION_PREFIXES.some((pre) => actionId.startsWith(pre)) && entry.level !== 'safe'
  }

  /** 页面侧就绪与过渡稳定检测：等启动加载层消失、顶层弹窗位置/尺寸/透明度连续两帧稳定 */
  const waitUiReadyInPage = async (maxMs = 1200): Promise<void> => {
    try {
      await runInPage(`(async () => {
        const deadline = performance.now() + ${Math.round(maxMs)};
        const modalSample = () => {
          const modals = [...document.querySelectorAll('.modal.show')].filter((m) => getComputedStyle(m).display !== 'none');
          if (!modals.length) return 'no-modal';
          const m = modals[modals.length - 1];
          const s = m.querySelector('.sheet') || m;
          const r = s.getBoundingClientRect();
          return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height), getComputedStyle(s).opacity].join(',');
        };
        // 1. 等启动 loading 消失
        while (document.querySelector('.loading-screen') && performance.now() < deadline) {
          await new Promise((r) => setTimeout(r, 30));
        }
        // 2. 连续两次采样一致视为稳定（20ms 间隔，CSS 弹窗过渡通常 150~200ms 内结束）
        let prev = modalSample();
        await new Promise((r) => setTimeout(r, 20));
        while (performance.now() < deadline) {
          const cur = modalSample();
          if (cur === prev) return true;
          prev = cur;
          await new Promise((r) => setTimeout(r, 20));
        }
        return true;
      })()`)
    } catch {
      // 就绪检测尽力而为，不阻塞后续结构化动作自身的元素存在性校验
    }
  }

  /** 全局统一节流执行器：前置最小 10ms 间隔 + 可选 UI 稳定等待 + 后置缓冲（最小 10ms） */
  const runWithPacing = async <T>(job: () => Promise<T>, opts: { uiPaced: boolean; settleMs: number; waitReady: boolean; signal?: AbortSignal }): Promise<T> => {
    const sinceLast = Date.now() - lastActionEndAt
    // 内留 2ms 计时器余量，确保调用方真实观测到的间隔严格 ≥10ms
    if (sinceLast < MIN_ACTION_BUFFER_MS + 2) await sleepAbortable(MIN_ACTION_BUFFER_MS + 2 - sinceLast, opts.signal)
    if (opts.uiPaced && opts.waitReady) await waitUiReadyInPage(1200)
    if (opts.signal?.aborted) throw new AgentError('CANCELLED', '动作执行前已取消')
    try {
      return await job()
    } finally {
      const postMs = Math.max(MIN_ACTION_BUFFER_MS, opts.uiPaced ? opts.settleMs : Math.min(opts.settleMs, ACTION_GAP_MS))
      try { await sleepAbortable(postMs, opts.signal) } catch { /* 取消时也记录结束时间，防下一动作 0ms 跟进 */ }
      lastActionEndAt = Date.now()
    }
  }

  let serialQueue: Promise<unknown> = Promise.resolve()
  function enqueue<T>(job: () => Promise<T>, paceOpts?: { uiPaced?: boolean; settleMs?: number; waitReady?: boolean }): Promise<T> {
    const run = () =>
      runWithPacing(job, {
        uiPaced: paceOpts?.uiPaced !== false,
        settleMs: clampBufferMs(paceOpts?.settleMs, DEFAULT_UI_SETTLE_MS),
        waitReady: paceOpts?.waitReady !== false,
      })
    const next = serialQueue.then(run, run)
    serialQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  interface ActionPacingOverride {
    settleMs?: number
    waitReady?: boolean
  }

  async function executeActionCore(
    actionId: string,
    rawParams: Record<string, unknown>,
    ctx: TaskRunContext,
    inBatch = false,
    pacing?: ActionPacingOverride,
  ): Promise<unknown> {
    const entry = actionMap.get(actionId)
    if (!entry) {
      throw new AgentError('UNKNOWN_ACTION', `未知语义动作：${actionId}`, '先调用 GET /agent/manifest 获取完整 snake_case 动作列表')
    }
    const isBatch = entry.id === 'batch'
    const params = validateParams(entry, rawParams)
    if (!isBatch) {
      delete params.confirm
      delete params.dry_run
    }
    if (ctx.signal.aborted) throw new AgentError('CANCELLED', `动作 ${actionId} 已取消`)

    if (isBatch) {
      return entry.run(params, ctx)
    }

    // 顶层 /agent/invoke 已在 enqueue 内时，这里负责 batch / replay 子步骤与单次动作的细粒度节流
    const uiPaced = isUiPacingAction(actionId, entry)
    const settleMs = clampBufferMs(pacing?.settleMs, uiPaced ? DEFAULT_UI_SETTLE_MS : ACTION_GAP_MS)
    const waitReady = pacing?.waitReady !== false

    activeRunningCount++
    try {
      return await runWithPacing(
        async () => {
          const result = await entry.run(params, { ...ctx, runInPage })
          if (ctx.signal.aborted) throw new AgentError('CANCELLED', `动作 ${actionId} 被取消`)
          stateVersion += 1
          if (!inBatch && recording && entry.recordable !== false && entry.level !== 'danger') {
            recordedSteps.push({ action: entry.id, params: redactParams(params) as Record<string, unknown> })
          }
          return result
        },
        { uiPaced, settleMs, waitReady, signal: ctx.signal },
      )
    } finally {
      activeRunningCount--
    }
  }

  async function invokeAction(
    body: Record<string, unknown>,
    req: IncomingMessage,
  ): Promise<{ httpStatus: number; payload: Record<string, unknown> }> {
    const t0 = Date.now()
    const actionId = typeof body.action === 'string' ? body.action : ''
    const rawParams = (body.params && typeof body.params === 'object' ? body.params : {}) as Record<string, unknown>
    const dryRun = body.dry_run === true || rawParams.dry_run === true
    const confirmFlag = body.confirm === true || rawParams.confirm === true
    const wantAsync = body.async === true || body.wait === false

    const writeAudit = (ok: boolean, code?: string) => {
      const specEntry = actionMap.get(actionId)
      const line: Record<string, unknown> = {
        ts: Date.now(),
        source: 'agent',
        caller: req.socket.remoteAddress || '127.0.0.1',
        action: actionId || '<empty>',
        level: specEntry?.level ?? 'unknown',
        dry_run: dryRun,
        ok,
        ...(code ? { code } : {}),
        duration_ms: Date.now() - t0,
        params_summary: redactParams(rawParams),
      }
      auditLog.push(line)
      if (auditLog.length > 500) auditLog.shift()
      try {
        deps.service.audit({ ...line })
      } catch {
        // 审计文件写入异常不影响接口本身
      }
      if (code) {
        pushLog(ok ? 'info' : 'error', ok ? `agent action ${actionId} ok` : `agent action ${actionId} failed: ${code}`)
      }
    }

    try {
      if (!actionId) throw new AgentError('INVALID_PARAMS', '缺少 action 字段（snake_case 语义动作名）')
      const entry = actionMap.get(actionId)
      if (!entry) {
        throw new AgentError('UNKNOWN_ACTION', `未知动作：${actionId}`, `支持的动作共 ${actionEntries.length} 个，请先 GET /agent/manifest 查看 actions 列表`)
      }
      const checked = validateParams(entry, rawParams)

      if (dryRun) {
        writeAudit(true, 'DRY_RUN')
        return {
          httpStatus: 200,
          payload: {
            protocol_version: PROTOCOL_VERSION,
            ok: true,
            dry_run: true,
            task_id: null,
            result: {
              preview: true,
              action: entry.id,
              title: entry.title,
              level: entry.level,
              danger: entry.danger,
              would_require_confirm: entry.danger,
              params: redactParams(checked),
            },
            state_version: stateVersion,
          },
        }
      }

      if (entry.danger && !confirmFlag) {
        writeAudit(false, 'DANGER_CONFIRM_REQUIRED')
        return {
          httpStatus: 200,
          payload: {
            protocol_version: PROTOCOL_VERSION,
            ok: false,
            task_id: null,
            error: {
              code: 'DANGER_CONFIRM_REQUIRED',
              message: `动作「${entry.title}」（${entry.id}）属于 danger 危险操作，需要显式确认`,
              hint: '确认无误后传 confirm:true（或先传 dry_run:true 预演）；脚本批处理也可在 batch 参数中传 confirm:true',
            },
            state_version: stateVersion,
          },
        }
      }

      const taskId = 'task_' + crypto.randomBytes(6).toString('hex')
      const controller = new AbortController()
      const task: TaskRecord = {
        id: taskId,
        action: actionId,
        status: 'queued',
        params: redactParams(checked) as Record<string, unknown>,
        startedAt: Date.now(),
        controller,
      }
      tasks.set(taskId, task)
      while (tasks.size > 200) {
        const oldestKey = tasks.keys().next().value as string | undefined
        if (!oldestKey) break
        const old = tasks.get(oldestKey)
        if (old && (old.status === 'done' || old.status === 'error' || old.status === 'cancelled')) tasks.delete(oldestKey)
        else break
      }

      const timeoutMs = Math.max(1000, Math.min(120000, Number(body.timeout_ms) || 30000))
      const maxWaitMs = Math.max(500, Math.min(timeoutMs, Number(body.max_wait_ms) || timeoutMs))
      const uiPacedEntry = isUiPacingAction(actionId, entry)
      const defaultSettleForBody = uiPacedEntry ? DEFAULT_UI_SETTLE_MS : ACTION_GAP_MS
      const settleMsBody = body.settle_ms !== undefined ? clampBufferMs(body.settle_ms, defaultSettleForBody) : defaultSettleForBody
      const waitReadyBody = body.wait_ready !== false
      if (actionId === 'batch' && rawParams.settle_ms === undefined && body.settle_ms !== undefined) {
        rawParams.settle_ms = settleMsBody
        checked.settle_ms = settleMsBody
      }

      const executionPromise = enqueue(async () => {
        if (task.status === 'cancelled' || controller.signal.aborted) return
        task.status = 'running'
        const ctx: TaskRunContext = { taskId, signal: controller.signal, sleep, runInPage }
        let timer: NodeJS.Timeout | null = null
        try {
          const timeoutPromise = new Promise<never>((_, rej) => {
            timer = setTimeout(() => {
              controller.abort()
              rej(new AgentError('ACTION_TIMEOUT', `动作「${actionId}」超过 ${timeoutMs}ms 未完成`, '可增大 timeout_ms，或先检查弹窗/同步状态后重试'))
            }, timeoutMs)
            timer.unref?.()
          })
          const result = await Promise.race([
            executeActionCore(actionId, checked, ctx, false, { settleMs: settleMsBody, waitReady: waitReadyBody }),
            timeoutPromise,
          ])
          if (!controller.signal.aborted && (task as TaskRecord).status !== 'cancelled') {
            task.status = 'done'
            task.result = result
            task.finishedAt = Date.now()
            writeAudit(true)
            broadcastSse('invoke_done', { task_id: taskId, action: actionId, ok: true, state_version: stateVersion })
          }
          return result
        } catch (e) {
          const err = toAgentError(e)
          if (!controller.signal.aborted || err.code !== 'CANCELLED') {
            if ((task as TaskRecord).status === 'cancelled') {
              // 已被外部取消
            } else {
            task.status = 'error'
            task.error = err
            task.finishedAt = Date.now()
            }
          }
          writeAudit(false, err.code)
          broadcastSse('invoke_done', { task_id: taskId, action: actionId, ok: false, error: err, state_version: stateVersion })
          throw e
        } finally {
          if (timer) clearTimeout(timer)
        }
      }, { uiPaced: false, settleMs: MIN_ACTION_BUFFER_MS, waitReady: false })

      // 防止调用方使用 async:true 时产生未处理的 rejection
      executionPromise.catch(() => undefined)

      if (wantAsync) {
        return {
          httpStatus: 200,
          payload: {
            protocol_version: PROTOCOL_VERSION,
            ok: true,
            task_id: taskId,
            status: 'running',
            state_version: stateVersion,
            hint: `稍后调用 POST /agent/wait {\"until\":\"task_done:${taskId}\"} 或 GET /agent/tasks/${taskId} 获取结果`,
          },
        }
      }

      try {
        type RaceOutcome = { completed: boolean; failed: boolean; result?: unknown; err?: unknown }
        const result: RaceOutcome = await Promise.race<RaceOutcome>([
          executionPromise.then((r): RaceOutcome => ({ completed: true, result: r, failed: false })).catch((e): RaceOutcome => ({ completed: true, result: null, failed: true, err: e })),
          sleep(maxWaitMs).then((): RaceOutcome => ({ completed: false, failed: false })),
        ])
        if (!result.completed) {
          return {
            httpStatus: 200,
            payload: {
              protocol_version: PROTOCOL_VERSION,
              ok: true,
              task_id: taskId,
              status: 'running',
              state_version: stateVersion,
            },
          }
        }
        if ((task as TaskRecord).status === 'cancelled') {
          return {
            httpStatus: 200,
            payload: {
              protocol_version: PROTOCOL_VERSION,
              ok: false,
              task_id: null,
              error: { code: 'CANCELLED', message: '任务已取消' },
              state_version: stateVersion,
            },
          }
        }
        if (result.failed) {
          const err = toAgentError(result.err)
          let pageSnap: unknown = null
          try {
            pageSnap = await runInPage(stateInPageScript(1, true))
          } catch {
            // 忽略错误时的补充快照失败
          }
          const snapObj = pageSnap as { page?: string; modal?: string | null; modals?: unknown } | null
          return {
            httpStatus: 200,
            payload: {
              protocol_version: PROTOCOL_VERSION,
              ok: false,
              task_id: null,
              error: { code: err.code, message: err.message, ...(err.hint ? { hint: err.hint } : {}) },
              state_version: stateVersion,
              page: snapObj?.page ?? null,
              modal: snapObj?.modal ?? null,
              elapsed_ms: Date.now() - t0,
            },
          }
        }
        let snap: Record<string, unknown> | null = null
        try {
          const rawSnap = (await runInPage(stateInPageScript(1, true))) as Record<string, unknown>
          snap = { page: rawSnap.page, modal: rawSnap.modal, modals: rawSnap.modals, vault_id: rawSnap.vault_id }
        } catch {
          // 忽略快照读取异常
        }
        return {
          httpStatus: 200,
          payload: {
            protocol_version: PROTOCOL_VERSION,
            ok: true,
            task_id: null,
            result: result.result === undefined ? null : result.result,
            state_version: stateVersion,
            elapsed_ms: Date.now() - t0,
            ...(snap || {}),
          },
        }
      } catch (e) {
        const err = toAgentError(e)
        return {
          httpStatus: 200,
          payload: {
            protocol_version: PROTOCOL_VERSION,
            ok: false,
            task_id: null,
            error: err,
            state_version: stateVersion,
          },
        }
      }
    } catch (e) {
      const err = toAgentError(e)
      writeAudit(false, err.code)
      return {
        httpStatus: 200,
        payload: { protocol_version: PROTOCOL_VERSION, ok: false, task_id: null, error: err, state_version: stateVersion },
      }
    }
  }

  /* ---------- wait 实现 ---------- */
  async function waitUntil(until: unknown, timeoutMsRaw: number, signal?: { cancelled: boolean }): Promise<{ met: boolean; elapsed_ms: number }> {
    const timeoutMs = Math.max(100, Math.min(60000, Number(timeoutMsRaw) || 10000))
    const start = Date.now()
    const deadline = start + timeoutMs

    if (typeof until === 'string' && until.startsWith('task_done:')) {
      const tid = until.slice('task_done:'.length)
      while (Date.now() < deadline) {
        if (signal?.cancelled) throw new AgentError('CANCELLED', 'wait 已被取消')
        const t = tasks.get(tid)
        if (!t) throw new AgentError('TASK_NOT_FOUND', `找不到任务：${tid}`)
        if (t.status === 'done' || t.status === 'error' || t.status === 'cancelled') {
          return { met: t.status === 'done', elapsed_ms: Date.now() - start }
        }
        await sleep(100)
      }
      return { met: false, elapsed_ms: Date.now() - start }
    }

    let stableCount = 0
    let prevSig = ''
    while (Date.now() < deadline) {
      if (signal?.cancelled) throw new AgentError('CANCELLED', 'wait 已被取消')
      let ok = false
      if (until === 'stable') {
        const sig = String(await runInPage(DOM_SIGNATURE_JS))
        const busy = activeRunningCount > 0
        if (sig === prevSig && !busy) stableCount++
        else stableCount = 0
        prevSig = sig
        ok = stableCount >= 2
      } else if (typeof until === 'string') {
        ok = (await runInPage(`(async () => {
          ${COMMON_JS}
          const u = ${JSON.stringify(until)};
          const bodyText = document.body.innerText || '';
          if (u === 'no_modal' || u === 'modal_closed') return allModals().length === 0;
          if (u === 'modal_open') return allModals().length > 0;
          if (u.startsWith('text:')) return bodyText.includes(u.slice(5));
          if (u.startsWith('testid:')) { const el = document.querySelector('[data-testid="' + u.slice(7).replace(/"/g, '') + '"]'); return !!el; }
          if (u.startsWith('selector:')) {
            let sel = u.slice(9);
            let visOnly = false;
            if (sel.endsWith(':visible')) { sel = sel.slice(0, -8); visOnly = true; }
            try {
              const els = [...document.querySelectorAll(sel)];
              return visOnly ? els.some((el) => visible(el)) : els.length > 0;
            } catch (e) { return false; }
          }
          if (u.startsWith('page:')) {
            const want = u.slice(5);
            const cur = document.querySelector('.loading-screen') ? 'loading' : (document.querySelector('.vault-body') ? 'vault' : 'home');
            return cur === want;
          }
          return false;
        })()`)) as boolean
      } else if (until && typeof until === 'object') {
        const cond = until as Record<string, unknown>
        const st = (await runInPage(stateInPageScript(1, true))) as Record<string, unknown>
        ok = true
        if (cond.modal_count !== undefined && (st.modals as { count: number }).count !== cond.modal_count) ok = false
        if (cond.page !== undefined && st.page !== cond.page) ok = false
        if (cond.busy !== undefined && (activeRunningCount > 0) !== Boolean(cond.busy)) ok = false
        if (cond.text !== undefined) ok = ok && String(st.summary_text || '').includes(String(cond.text))
        if (cond.selector) {
          const found = (await runInPage(`(() => { try { return !!document.querySelector(${JSON.stringify(String(cond.selector))}); } catch (e) { return false; } })()`)) as boolean
          ok = ok && found
        }
      }
      if (ok) return { met: true, elapsed_ms: Date.now() - start }
      await sleep(120)
    }
    return { met: false, elapsed_ms: Date.now() - start }
  }

  /* ---------- 截图引擎（own_surface、遮挡无关、多种格式/返回形态/变换） ---------- */
  async function captureFrame(opts: Record<string, unknown>): Promise<{
    img: NativeImage
    width: number
    height: number
    dpi: number
    restoredMinimized: boolean
    wasOccluded: boolean
  }> {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win || win.isDestroyed()) throw new AgentError('NO_WINDOW', '当前没有应用窗口', undefined, 503)

    const source = String(opts.source || 'own_surface')
    if (source !== 'own_surface' && source !== 'window') {
      throw new AgentError('capability_not_supported', `不支持截图来源 source=${source}（支持 own_surface / window）`, '使用 own_surface 即可在窗口被遮挡、后台时正确截取应用自身渲染画面')
    }

    const wasMinimized = win.isMinimized()
    const wasHidden = !win.isVisible()
    const wasOccluded = wasHidden || wasMinimized || win.getOpacity() === 0
    let restoredMinimized = false

    if (wasMinimized) {
      if (opts.on_minimized === 'error') {
        throw new AgentError('WINDOW_MINIMIZED', '窗口当前处于最小化状态', '恢复窗口后再截图，或不传 on_minimized=error 让接口临时恢复截图后还原最小化')
      }
      win.restore()
      restoredMinimized = true
      await sleep(260)
    } else if (wasHidden) {
      win.showInactive()
      await sleep(200)
    }

    // 强制失效重绘：即使窗口 opacity=0 或后台遮挡，也能拿到最新帧而非旧帧缓存
    win.webContents.invalidate()
    await sleep(110)

    try {
      let img = await win.webContents.capturePage()
      const size0 = img.getSize()
      if (size0.width < 2 || size0.height < 2) throw new AgentError('EMPTY_FRAME', 'capturePage 返回 0 尺寸空图', '窗口可能尚未完成首帧渲染', 503)

      const scope = String(opts.scope || 'window')
      if (scope === 'region' || opts.region) {
        const reg = (opts.region && typeof opts.region === 'object' ? opts.region : opts) as Record<string, unknown>
        const sx = size0.width / Math.max(1, win.getContentBounds().width)
        const sy = size0.height / Math.max(1, win.getContentBounds().height)
        const x = opts.region ? Number(reg.x) : Number(reg.x)
        const y = Number(reg.y)
        const w = Number(reg.width ?? reg.w)
        const h = Number(reg.height ?? reg.h)
        if (![x, y, w, h].every(Number.isFinite) || w < 1 || h < 1) throw new AgentError('INVALID_PARAMS', 'region 需要有限的 x, y, width(w), height(h)')
        img = img.crop({ x: Math.max(0, Math.round(x * sx)), y: Math.max(0, Math.round(y * sy)), width: Math.round(w * sx), height: Math.round(h * sy) })
      } else if (scope === 'selector' || opts.selector || opts.testid) {
        const sel = opts.testid
          ? `[data-testid="${String(opts.testid).replace(/"/g, '')}"]`
          : String(opts.selector || '')
        const rect = (await win.webContents.executeJavaScript(`(() => {
          try {
            const el = document.querySelector(${JSON.stringify(sel)});
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
          } catch (e) { return null; }
        })()`, false)) as { x: number; y: number; width: number; height: number } | null
        if (!rect || rect.width < 1) throw new AgentError('ELEMENT_NOT_FOUND', `找不到用于区域截图的控件：${sel}`)
        const sx = size0.width / Math.max(1, win.getContentBounds().width)
        const sy = size0.height / Math.max(1, win.getContentBounds().height)
        img = img.crop({
          x: Math.max(0, Math.round(rect.x * sx)),
          y: Math.max(0, Math.round(rect.y * sy)),
          width: Math.min(size0.width, Math.round(rect.width * sx)),
          height: Math.min(size0.height, Math.round(rect.height * sy)),
        })
      }

      const scale = Number(opts.scale)
      let targetW = img.getSize().width
      let targetH = img.getSize().height
      if (Number.isFinite(scale) && scale > 0 && scale <= 3 && scale !== 1) {
        targetW = Math.max(1, Math.round(targetW * scale))
        targetH = Math.max(1, Math.round(targetH * scale))
      }
      const maxW = Number(opts.max_width)
      const maxH = Number(opts.max_height)
      if (Number.isFinite(maxW) && maxW > 0 && targetW > maxW) {
        targetH = Math.max(1, Math.round((targetH * maxW) / targetW))
        targetW = Math.round(maxW)
      }
      if (Number.isFinite(maxH) && maxH > 0 && targetH > maxH) {
        targetW = Math.max(1, Math.round((targetW * maxH) / targetH))
        targetH = Math.round(maxH)
      }
      if (targetW !== img.getSize().width || targetH !== img.getSize().height) {
        img = img.resize({ width: targetW, height: targetH, quality: 'good' })
      }

      return {
        img,
        width: img.getSize().width,
        height: img.getSize().height,
        dpi: win.webContents.getZoomFactor(),
        restoredMinimized,
        wasOccluded,
      }
    } finally {
      // 还原窗口原本的最小化/隐藏状态
      if (restoredMinimized) {
        try {
          win.minimize()
        } catch {
          // 忽略还原异常
        }
      } else if (wasHidden && opts.keep_visible !== true) {
        try {
          win.hide()
        } catch {
          // 忽略还原异常
        }
      }
    }
  }

  async function handleScreenshot(opts: Record<string, unknown>, res: ServerResponse, legacyMode: boolean): Promise<void> {
    const formatRaw = String(opts.format || 'png').toLowerCase()
    const format = formatRaw === 'jpg' ? 'jpeg' : formatRaw
    const as = legacyMode && !opts.as ? 'binary' : String(opts.as || 'path')
    const quality = Math.max(1, Math.min(100, Number(opts.quality) || 80))

    let captured = await captureFrame(opts)
    const wantStable = opts.wait_stable === true || opts.wait_stable === 'true' || opts.wait_stable === '1'
    let stableStatus = 'not_requested'
    if (wantStable) {
      const timeout = Math.max(200, Math.min(5000, Number(opts.timeout_ms) || 2500))
      const deadline = Date.now() + timeout
      let prevHash = crypto.createHash('sha256').update(captured.img.toBitmap()).digest('hex')
      let isStable = false
      while (Date.now() < deadline) {
        await sleep(150)
        captured = await captureFrame(opts)
        const h = crypto.createHash('sha256').update(captured.img.toBitmap()).digest('hex')
        if (h === prevHash) {
          isStable = true
          break
        }
        prevHash = h
      }
      stableStatus = isStable ? 'ok' : 'timeout_best_effort'
    }

    const { img, width, height, dpi, restoredMinimized, wasOccluded } = captured
    const frameId = 'frame_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex')
    const analysis = analyzeBitmap(img)
    if (analysis.empty) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'X-Frame-Id': frameId })
      res.end(
        JSON.stringify({
          protocol_version: PROTOCOL_VERSION,
          ok: false,
          error: { code: 'EMPTY_FRAME', message: '截到的画面为纯色空帧，已拒绝返回空白图', hint: '请稍后重试或传 wait_stable:true' },
          state_version: stateVersion,
        }),
      )
      return
    }

    let buf: Buffer
    let mime = 'image/png'
    let ext = 'png'
    let rawStride: number | undefined
    if (format === 'png') {
      buf = img.toPNG()
    } else if (format === 'jpeg') {
      buf = img.toJPEG(quality)
      mime = 'image/jpeg'
      ext = 'jpg'
    } else if (format === 'webp') {
      const pngB64 = 'data:image/png;base64,' + img.toPNG().toString('base64')
      buf = await encodeWebpViaCanvas(BrowserWindow.getAllWindows()[0], pngB64, quality)
      mime = 'image/webp'
      ext = 'webp'
    } else if (format === 'bmp' || format === 'raw') {
      buf = img.toBitmap()
      mime = 'application/octet-stream'
      ext = 'raw'
      rawStride = width * 4
    } else {
      throw new AgentError('capability_not_supported', `不支持的截图格式 format=${format}`, '支持 png / jpeg / webp（原始像素请用 format=raw 或 as=raw）')
    }

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
    const bmp = img.toBitmap()
    const diffInfo = computeDiff(bmp, lastFrame?.bmp ?? Buffer.alloc(0), width, height)
    lastFrame = { bmp: Buffer.from(bmp), width, height }

    const filename = `${frameId}.${ext}`
    const filePath = path.join(shotsDir, filename)
    const serveUrl = (p: string) => `${boundUrl}${p}`
    const needFile =
      as === 'path' || as === 'url' || as === 'tree' || opts.save_file === true || opts.save_file === 'true'
    if (needFile && rawStride === undefined) fs.writeFileSync(filePath, buf)

    const metaHeaders: Record<string, string | number> = {
      'Content-Type': mime,
      'X-Frame-Id': frameId,
      'X-Width': width,
      'X-Height': height,
      'X-Dpi': Number(dpi.toFixed(3)),
      'X-Occluded': wasOccluded ? '1' : '0',
      'X-Mime': mime,
      'X-Sha256': sha256,
      'X-Bytes': buf.length,
      'X-Frame-Source': 'own_surface',
      'X-Restored': restoredMinimized ? '1' : '0',
      'X-State-Version': stateVersion,
    }
    if (rawStride) {
      metaHeaders['X-Stride'] = rawStride
      metaHeaders['X-Pixel-Format'] = 'bgra'
    }
    if (stableStatus !== 'not_requested') metaHeaders['X-Wait-Stable'] = stableStatus

    const writeHead = () => {
      const safeHeaders: Record<string, string | number> = {}
      for (const [k, v] of Object.entries(metaHeaders)) safeHeaders[k] = v
      return safeHeaders
    }

    if (as === 'binary' || (legacyMode && as === 'binary')) {
      res.writeHead(200, { ...writeHead(), 'Content-Length': buf.length })
      res.end(buf)
      return
    }
    if (as === 'raw' || rawStride !== undefined) {
      res.writeHead(200, { ...writeHead(), 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length })
      res.end(buf)
      return
    }

    const baseMeta: Record<string, unknown> = {
      protocol_version: PROTOCOL_VERSION,
      ok: true,
      frame_id: frameId,
      width,
      height,
      dpi: Number(dpi.toFixed(3)),
      mime,
      bytes: buf.length,
      sha256,
      source: 'own_surface',
      occluded: wasOccluded,
      restored_from_minimized: restoredMinimized,
      state_version: stateVersion,
      timestamp: Date.now(),
      diff: diffInfo,
    }

    const sendJson = (extra: Record<string, unknown>) => {
      const headersOnlyJson: Record<string, string | number> = { ...writeHead(), 'Content-Type': 'application/json; charset=utf-8' }
      delete headersOnlyJson['X-Bytes']
      res.writeHead(200, headersOnlyJson)
      res.end(JSON.stringify({ ...baseMeta, ...extra }))
    }

    if (as === 'base64') {
      sendJson({ base64: buf.toString('base64') })
    } else if (as === 'data_uri') {
      sendJson({ data_uri: `data:${mime};base64,${buf.toString('base64')}` })
    } else if (as === 'path') {
      sendJson({ path: filePath })
    } else if (as === 'url') {
      if (!fs.existsSync(filePath) && rawStride === undefined) fs.writeFileSync(filePath, buf)
      sendJson({ url: serveUrl(`/shots/${filename}?token=${encodeURIComponent(token)}`) })
    } else if (as === 'hash') {
      sendJson({ ahash: perceptualHash(img), sha256 })
    } else if (as === 'diff') {
      sendJson({ diff: diffInfo })
    } else if (as === 'palette') {
      sendJson({ palette: analysis.palette, average_color: analysis.avgHex })
    } else if (as === 'tree') {
      sendJson({ tree: (await getPageState(4, true)).tree })
    } else if (as === 'ocr' || as === 'describe') {
      throw new AgentError('capability_not_supported', `本机内嵌接口未集成 ${as} 模型，返回 capability_not_supported`, '使用 as=tree 可直接获取精确的控件与文字结构化树（无幻觉、省 token）')
    } else {
      throw new AgentError('INVALID_PARAMS', `不支持的 as=${as}`, 'as 支持 binary | base64 | data_uri | path | url | raw | tree | diff | hash | palette')
    }
  }

  function buildManifest(): Record<string, unknown> {
    return {
      protocol: PROTOCOL_VERSION,
      protocol_version: PROTOCOL_VERSION,
      app: '松鼠密码',
      app_id: 'squirrel-pc',
      version: app.getVersion(),
      instance_id: INSTANCE_ID,
      pid: process.pid,
      capabilities: ['invoke', 'batch', 'state', 'screenshot', 'wait', 'events', 'cancel', 'audit', 'record', 'replay', 'clipboard'],
      screenshot: {
        sources: ['own_surface', 'window'],
        formats: ['png', 'jpeg', 'webp'],
        as: ['binary', 'base64', 'data_uri', 'path', 'url', 'raw', 'tree', 'diff', 'hash', 'palette'],
        unsupported_as: { ocr: '未内置 OCR 模型，请用 as=tree 获取精确文字与控件', describe: '未接入视觉模型' },
        scopes: ['window', 'region', 'selector'],
      },
      action_levels: {
        safe: '只读，无状态修改',
        normal: '常规界面/数据操作，自动执行',
        danger: '删除/清空/退出/执行任意代码等高风险操作，必须 confirm:true，且支持 dry_run:true 预演',
      },
      ui_coverage_note:
        '所有业务动作通过 VaultService / SyncService / window.nima IPC 与按钮共用同一处理函数；所有弹窗与列表操作可用 open_* / select_* / fill_form / submit_form / click_control / set_text 直接驱动真实按钮回调。有弹窗遮挡背景时一律返回 MODAL_BLOCKING 拒绝误点。',
      endpoints: {
        manifest: 'GET /agent/manifest（免 token）',
        invoke: 'POST /agent/invoke  {action, params, dry_run?, confirm?, async?, timeout_ms?}',
        state: 'GET /agent/state?depth=3&only_visible=true',
        screenshot: 'GET|POST /agent/screenshot?source=own_surface&format=jpeg&quality=80&max_width=1600&as=path',
        wait: 'POST /agent/wait  {until, timeout_ms}',
        cancel: 'POST /agent/cancel  {task_id}',
        tasks: 'GET /agent/tasks 或 GET /agent/tasks/<id>',
        events: 'GET /agent/events?token=...（SSE）',
        logs: 'GET /agent/logs?level=error',
        errors: 'GET /agent/errors',
        audit: 'GET /agent/audit',
        record: 'POST /agent/record  {op: start|stop|status|replay, ...}',
      },
      interaction_pacing: {
        description:
          '所有动作（含 /agent/invoke、batch、replay 与旧端点 /click、/clickTestId、/tap、/act）统一进入同一串行队列，强制最小缓冲间隔且任意缓冲参数最小不低于 10ms；UI 动作执行前自动等待启动加载层消失与弹窗动画位置/尺寸/透明度稳定，杜绝连续 API 点击狂闪或点穿未加载完成界面。',
        min_buffer_ms_floor: 10,
        default_ui_settle_ms: DEFAULT_UI_SETTLE_MS,
        default_action_gap_ms: ACTION_GAP_MS,
        fill_form_field_interval_ms: 25,
        params: 'POST /agent/invoke 可传 settle_ms（毫秒，钳制在 10~5000）与 wait_ready（默认 true）；batch 可传 settle_ms 与 wait_ready；环境变量 SQUIRREL_DEBUG_UI_SETTLE_MS / SQUIRREL_DEBUG_ACTION_GAP_MS 可改全局默认值。',
        modal_block_hint: '遇到 MODAL_BLOCKING / MODAL_ALREADY_OPEN 先调 close_top_modal 或 close_all_modals；遇到 MODAL_NOT_OPENED 说明按钮被当前页面状态拦截，先查 /agent/state 的 toast 与页面位置。',
      },
      discovery_file: discoveryFile,
      error_codes: [
        'UNAUTHORIZED',
        'INVALID_PARAMS',
        'UNKNOWN_ACTION',
        'DANGER_CONFIRM_REQUIRED',
        'MODAL_BLOCKING',
        'MODAL_ALREADY_OPEN',
        'ELEMENT_NOT_FOUND',
        'ELEMENT_NOT_VISIBLE',
        'ELEMENT_DISABLED',
        'NOT_ON_PAGE',
        'NO_OPEN_MODAL',
        'ACTION_TIMEOUT',
        'CANCELLED',
        'TASK_NOT_FOUND',
        'EMPTY_FRAME',
        'WINDOW_MINIMIZED',
        'capability_not_supported',
      ],
      actions: specsForManifest(),
    }
  }

  /* ---------- HTTP 工具 ---------- */
  function sendJson(res: ServerResponse, code: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    if (res.writableEnded || res.destroyed) return
    const text = JSON.stringify(body)
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Connection': 'close',
      ...extraHeaders,
    })
    res.end(text)
  }

  async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > MAX_BODY) {
          reject(new AgentError('INVALID_PARAMS', '请求体超过 32MB 上限', undefined, 413))
          req.destroy()
          return
        }
        chunks.push(c)
      })
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        if (!raw) return resolve({})
        try {
          const p = JSON.parse(raw)
          if (!p || typeof p !== 'object' || Array.isArray(p)) return reject(new AgentError('INVALID_JSON', 'JSON body 必须是对象'))
          resolve(p as Record<string, unknown>)
        } catch {
          reject(new AgentError('INVALID_JSON', '请求体不是合法 JSON'))
        }
      })
      req.on('error', (e) => reject(e))
    })
  }

  function isAuthorized(req: IncomingMessage, url: URL): boolean {
    const auth = req.headers.authorization
    if (typeof auth === 'string' && auth.startsWith('Bearer ') && auth.slice(7).trim() === token) return true
    const hdr = req.headers['x-debug-token']
    if (typeof hdr === 'string' && hdr === token) return true
    if (url.searchParams.get('token') === token) return true
    return false
  }

  function qBool(q: URLSearchParams, key: string, def: boolean): boolean {
    const v = q.get(key)
    if (v === null) return def
    return v === 'true' || v === '1' || v === 'yes'
  }

  let boundPort = preferredPort
  let boundUrl = `http://127.0.0.1:${boundPort}`
  let closing = false

  async function handleLegacy(pathname: string, method: string, q: URLSearchParams, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (pathname === '/ping') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Connection': 'close' })
      res.end('pong')
      return
    }
    if (pathname === '/agent/manifest' || pathname === '/manifest') {
      return sendJson(res, 200, buildManifest())
    }

    // 以下全部需要 token
    if (!isAuthorized(req, new URL(req.url || '/', 'http://127.0.0.1'))) {
      return sendJson(res, 401, {
        ok: false,
        protocol_version: PROTOCOL_VERSION,
        error: { code: 'UNAUTHORIZED', message: '缺少或错误的调试 token', hint: '读取 <userData>/debug-bridge.json 获取 token，用 Authorization: Bearer <token>、X-Debug-Token 或 ?token= 访问' },
      })
    }

    // 跨站网页来源保护：拒绝非本调试端口的 Origin（脚本/PowerShell 无 Origin 不受影响）
    const origin = req.headers.origin
    if (origin && origin !== boundUrl) {
      return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: '拒绝跨站网页来源调用调试接口' } })
    }

    /* ---------- /agent/* 标准协议 ---------- */
    if (pathname === '/agent/invoke' && method === 'POST') {
      const body = await readJsonBody(req)
      const out = await invokeAction(body, req)
      return sendJson(res, out.httpStatus, out.payload)
    }

    if (pathname === '/agent/state' && method === 'GET') {
      const depth = Number(q.get('depth')) || 3
      const onlyVis = qBool(q, 'only_visible', true)
      const st = await getPageState(depth, onlyVis)
      return sendJson(res, 200, st)
    }

    if (pathname === '/agent/screenshot' && (method === 'GET' || method === 'POST')) {
      const opts: Record<string, unknown> = {}
      for (const [k, v] of q.entries()) opts[k] = v
      if (method === 'POST') Object.assign(opts, await readJsonBody(req))
      if (typeof opts.region === 'string' && opts.region.includes(',')) {
        const [x, y, w, h] = opts.region.split(',').map(Number)
        opts.region = { x, y, width: w, height: h }
      }
      await handleScreenshot(opts, res, false)
      return
    }

    if (pathname === '/agent/wait' && method === 'POST') {
      const body = await readJsonBody(req)
      const state: { cancelled: boolean } = { cancelled: false }
      req.on('close', () => {
        if (!res.writableEnded) state.cancelled = true
      })
      try {
        const r = await waitUntil(body.until, Number(body.timeout_ms) || 10000, state)
        if (!r.met) {
          return sendJson(res, 200, {
            protocol_version: PROTOCOL_VERSION,
            ok: false,
            error: { code: 'WAIT_TIMEOUT', message: `等待条件在 ${body.timeout_ms || 10000}ms 内未满足`, hint: '调用 GET /agent/state 检查当前页面、弹窗或任务状态' },
            elapsed_ms: r.elapsed_ms,
            state_version: stateVersion,
          })
        }
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, ok: true, until: body.until, elapsed_ms: r.elapsed_ms, state_version: stateVersion })
      } catch (e) {
        const err = toAgentError(e)
        return sendJson(res, 200, { protocol_version: PROTOCOL_VERSION, ok: false, error: err, state_version: stateVersion })
      }
    }

    if (pathname === '/agent/cancel' && method === 'POST') {
      const body = await readJsonBody(req)
      const tid = String(body.task_id || '')
      const t = tasks.get(tid)
      if (!t) return sendJson(res, 404, { ok: false, protocol_version: PROTOCOL_VERSION, error: { code: 'TASK_NOT_FOUND', message: `找不到任务：${tid}` } })
      if (t.status === 'queued' || t.status === 'running') {
        t.controller.abort()
        t.status = 'cancelled'
        t.finishedAt = Date.now()
        stateVersion++
        broadcastSse('task_cancelled', { task_id: tid })
      }
      return sendJson(res, 200, { ok: true, protocol_version: PROTOCOL_VERSION, task_id: tid, status: t.status })
    }

    if (pathname === '/agent/tasks' && method === 'GET') {
      const list = [...tasks.values()].map(({ controller: _c, params, ...rest }) => ({ ...rest, params: redactParams(params) }))
      return sendJson(res, 200, { ok: true, protocol_version: PROTOCOL_VERSION, tasks: list.reverse() })
    }
    if (pathname.startsWith('/agent/tasks/') && method === 'GET') {
      const tid = pathname.slice('/agent/tasks/'.length)
      const t = tasks.get(tid)
      if (!t) return sendJson(res, 404, { ok: false, error: { code: 'TASK_NOT_FOUND', message: '任务不存在' } })
      const { controller: _c, ...rest } = t
      return sendJson(res, 200, { ok: true, protocol_version: PROTOCOL_VERSION, task: { ...rest, params: redactParams(t.params) } })
    }

    if (pathname === '/agent/events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      })
      res.write(`retry: 2000\n\n`)
      res.write(`event: hello\ndata: ${JSON.stringify({ protocol_version: PROTOCOL_VERSION, instance_id: INSTANCE_ID, state_version: stateVersion, ts: Date.now() })}\n\n`)
      sseClients.add(res)
      const heartbeat = setInterval(() => {
        try {
          res.write(`: ping ${Date.now()}\n\n`)
        } catch {
          clearInterval(heartbeat)
          sseClients.delete(res)
        }
      }, 15000)
      heartbeat.unref?.()
      req.on('close', () => {
        clearInterval(heartbeat)
        sseClients.delete(res)
      })
      return
    }

    if (pathname === '/agent/logs' && method === 'GET') {
      const lvl = q.get('level')
      const limit = Math.min(300, Math.max(1, Number(q.get('limit')) || 100))
      const list = logRing.filter((l) => !lvl || l.level === lvl).slice(-limit)
      return sendJson(res, 200, { ok: true, protocol_version: PROTOCOL_VERSION, logs: list })
    }
    if (pathname === '/agent/errors' && method === 'GET') {
      const errs = logRing.filter((l) => l.level === 'error').slice(-50)
      return sendJson(res, 200, { ok: true, protocol_version: PROTOCOL_VERSION, count: errs.length, errors: errs })
    }
    if (pathname === '/agent/audit' && method === 'GET') {
      const limit = Math.min(500, Math.max(1, Number(q.get('limit')) || 100))
      return sendJson(res, 200, { ok: true, protocol_version: PROTOCOL_VERSION, audit: auditLog.slice(-limit) })
    }

    if (pathname === '/agent/record' && method === 'POST') {
      const body = await readJsonBody(req)
      const op = String(body.op || 'status')
      if (op === 'start') {
        recording = true
        if (body.clear !== false) recordedSteps.length = 0
        return sendJson(res, 200, { ok: true, recording: true, cleared: body.clear !== false })
      }
      if (op === 'stop') {
        recording = false
        return sendJson(res, 200, { ok: true, recording: false, steps: [...recordedSteps], count: recordedSteps.length })
      }
      if (op === 'status') {
        return sendJson(res, 200, { ok: true, recording, count: recordedSteps.length })
      }
      if (op === 'replay') {
        const steps = Array.isArray(body.steps) ? (body.steps as Array<{ action: string; params?: Record<string, unknown> }>) : recordedSteps
        const confirmReplay = body.confirm === true
        const stopOnError = body.stop_on_error !== false
        const out = await enqueue(async () => {
          const results: Array<Record<string, unknown>> = []
          for (let i = 0; i < steps.length; i++) {
            const s = steps[i]
            const params = { ...(s.params || {}) }
            if (confirmReplay) params.confirm = true
            const actionEntry = actionMap.get(s.action)
            try {
              if (actionEntry?.danger && !confirmReplay) {
                throw new AgentError('DANGER_CONFIRM_REQUIRED', `回放步骤 ${i} (${s.action}) 为危险动作，需回放请求传 confirm:true`)
              }
              const controller = new AbortController()
              const r = await executeActionCore(
                s.action,
                params,
                { taskId: 'replay', signal: controller.signal, sleep, runInPage },
                true,
                { settleMs: body.settle_ms !== undefined ? clampBufferMs(body.settle_ms, DEFAULT_UI_SETTLE_MS) : undefined, waitReady: body.wait_ready !== false },
              )
              results.push({ index: i, action: s.action, ok: true, result: r })
            } catch (e) {
              results.push({ index: i, action: s.action, ok: false, error: toAgentError(e) })
              if (stopOnError) break
            }
          }
          return results
        })
        return sendJson(res, 200, { ok: out.every((r) => r.ok), results: out, state_version: stateVersion })
      }
      return sendJson(res, 400, { ok: false, error: { code: 'INVALID_PARAMS', message: `不支持的 record op=${op}（支持 start/stop/status/replay）` } })
    }

    if (pathname.startsWith('/shots/') && method === 'GET') {
      const name = path.basename(pathname.slice('/shots/'.length))
      const full = path.resolve(shotsDir, name)
      if (!name.startsWith('frame_') || path.dirname(full) !== path.resolve(shotsDir) || !fs.existsSync(full)) {
        return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '截图文件不存在或已清理' } })
      }
      const mime = name.endsWith('.jpg') ? 'image/jpeg' : name.endsWith('.webp') ? 'image/webp' : 'image/png'
      const data = fs.readFileSync(full)
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': data.length, 'Cache-Control': 'no-store', 'Connection': 'close' })
      res.end(data)
      return
    }

    /* ---------- 旧端点兼容（带 token，保留原返回格式方便另一个 AI 的脚本迁移） ---------- */
    const win = BrowserWindow.getAllWindows()[0] ?? null
    if (pathname === '/state' && method === 'GET') {
      const page = win && !win.isDestroyed() ? await win.webContents.executeJavaScript(legacyStatePageScript(), false).catch((e) => ({ error: String(e) })) : null
      return sendJson(res, 200, {
        ok: true,
        window: win ? { visible: win.isVisible(), focused: win.isFocused(), bounds: win.getBounds() } : null,
        page,
        sync: deps.sync.getState(),
        vaults: deps.service.listVaults().map((v) => ({ id: v.id, name: v.name, updatedAt: v.updatedAt })),
      })
    }
    if (pathname === '/screenshot' && method === 'GET') {
      await handleScreenshot({ format: 'png', as: q.get('as') || 'binary', ...Object.fromEntries(q.entries()) }, res, true)
      return
    }
    if (pathname === '/click' && (method === 'GET' || method === 'POST')) {
      const text = q.get('text') ?? ''
      if (!text) return sendJson(res, 400, { ok: false, message: '需要 text 参数' })
      const r = await enqueue(
        () => runInPage(clickInPageScript({ text })),
        { uiPaced: true, settleMs: clampBufferMs(q.get('settle_ms'), DEFAULT_UI_SETTLE_MS) },
      )
      return sendJson(res, 200, r)
    }
    if (pathname === '/clickTestId' && method === 'GET') {
      const id = q.get('id') ?? ''
      const r = await enqueue(
        () => runInPage(clickInPageScript({ testid: id })),
        { uiPaced: true, settleMs: clampBufferMs(q.get('settle_ms'), DEFAULT_UI_SETTLE_MS) },
      )
      return sendJson(res, 200, r)
    }
    if (pathname === '/eval' && (method === 'GET' || method === 'POST')) {
      const js = q.get('js') ?? ''
      if (!js) return sendJson(res, 400, { ok: false, message: '需要 js 参数' })
      try {
        const result = await enqueue(() => runInPage(js), { uiPaced: false, settleMs: ACTION_GAP_MS })
        return sendJson(res, 200, { ok: true, result: result ?? null })
      } catch (e) {
        return sendJson(res, 200, { ok: false, message: String(e) })
      }
    }
    if (pathname === '/clipboard' && method === 'GET') {
      const text = await readClipboard()
      return sendJson(res, 200, { ok: true, text, length: text.length })
    }
    if (pathname === '/apiInfo' && method === 'GET') {
      const info = win ? await win.webContents.executeJavaScript('window.nima.getApiInfo()', false).catch(() => null) : null
      return sendJson(res, 200, { ok: true, info })
    }
    if (pathname === '/tap' && (method === 'GET' || method === 'POST')) {
      const x = Number(q.get('x'))
      const y = Number(q.get('y'))
      if (!Number.isFinite(x) || !Number.isFinite(y)) return sendJson(res, 400, { ok: false, message: '需要 x、y 参数' })
      if (!win) return sendJson(res, 503, { ok: false, message: '没有窗口' })
      const r = await enqueue(
        async () => {
          // 弹窗遮挡保护：有弹窗时坐标不在弹窗内部则拒绝点穿背景
          const hit = (await runInPage(`(() => {
            const mods = [...document.querySelectorAll('.modal.show')].filter((m) => getComputedStyle(m).display !== 'none');
            if (!mods.length) return { blocking: false };
            const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
            const top = mods[mods.length - 1];
            const sheet = top.querySelector('.sheet') || top;
            if (el && sheet.contains(el)) return { blocking: false };
            return { blocking: true, modals: mods.map((m) => (m.querySelector('h3') || {}).textContent || '弹窗') };
          })()`)) as { blocking: boolean; modals?: string[] }
          if (hit.blocking) {
            return { ok: false, code: 'MODAL_BLOCKING', message: `坐标 (${Math.round(x)},${Math.round(y)}) 被未关闭弹窗遮挡，拒绝点穿背景`, modals: hit.modals }
          }
          // 安全与免打扰：不调用 win.focus()；按下与抬起间隔 ≥10ms，避免同微秒连发导致丢 click 事件
          win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 })
          await sleep(15)
          win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 })
          return { ok: true, x: Math.round(x), y: Math.round(y) }
        },
        { uiPaced: true, settleMs: clampBufferMs(q.get('settle_ms'), DEFAULT_UI_SETTLE_MS) },
      )
      return sendJson(res, 200, r)
    }
    if (pathname === '/act' && method === 'GET') {
      const what = q.get('do') ?? ''
      try {
        if (what.startsWith('sync')) {
          const out = await enqueue(
            async () => {
              switch (what) {
                case 'syncConnect': {
                  const r = deps.sync.connect(q.get('deviceId') ?? '')
                  return { ok: r.ok, action: what, result: r, sync: deps.sync.getState() }
                }
                case 'syncAccept':
                  deps.sync.acceptPair()
                  break
                case 'syncReject':
                  deps.sync.rejectPair()
                  break
                case 'syncCancel':
                  deps.sync.cancel()
                  break
                case 'syncRescan':
                  deps.sync.rescan()
                  break
                case 'syncAction': {
                  const action = q.get('action') ?? ''
                  if (action !== 'send' && action !== 'receive' && action !== 'sync') {
                    return { ok: false, statusCode: 400, message: 'action 只能是 send / receive / sync' }
                  }
                  const r = deps.sync.chooseAction(action as SyncAction, q.get('vaultId') ?? undefined)
                  return { ok: r.ok, action: what, result: r, sync: deps.sync.getState() }
                }
                default:
                  return { ok: false, statusCode: 400, message: `未知的 /act 同步操作：${what}` }
              }
              return { ok: true, action: what, sync: deps.sync.getState() }
            },
            { uiPaced: false, settleMs: ACTION_GAP_MS },
          )
          const { statusCode, ...body } = out as Record<string, unknown> & { statusCode?: number }
          return sendJson(res, Number(statusCode) || 200, body)
        }
        switch (what) {
          default: {
            // 兼容把语义 action 名传给 /act?do=xxx 的新写法
            if (actionMap.has(what)) {
              const out = await invokeAction({ action: what, params: Object.fromEntries(q.entries()) }, req)
              return sendJson(res, out.httpStatus, out.payload)
            }
            return sendJson(res, 400, { ok: false, message: '不支持的动作：' + what })
          }
        }
        return sendJson(res, 200, { ok: true, action: what, sync: deps.sync.getState() })
      } catch (e) {
        return sendJson(res, 200, { ok: false, action: what, message: errText(e), sync: deps.sync.getState() })
      }
    }

    return sendJson(res, 404, { ok: false, message: '未知接口：' + pathname })
  }

  const server = http.createServer((req, res) => {
    const method = (req.method || 'GET').toUpperCase()
    let pathname = '/'
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    } catch {
      pathname = '/'
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    void handleLegacy(pathname, method, url.searchParams, req, res).catch((e) => {
      const err = toAgentError(e)
      sendJson(res, e instanceof AgentError ? e.status : 500, { ok: false, protocol_version: PROTOCOL_VERSION, error: err, state_version: stateVersion })
    })
  })

  // 渲染进程异常与控制台错误收集
  const cleanups: Array<() => void> = []
  const attachWindow = (win: BrowserWindow) => {
    const wc = win.webContents
    const onConsole = (...args: unknown[]) => {
      // 兼容 Electron 新旧 console-message 两种回调签名
      if (args.length >= 2 && args[1] && typeof args[1] === 'object' && 'message' in (args[1] as Record<string, unknown>)) {
        const d = args[1] as { level?: string | number; message?: string; lineNumber?: number; sourceId?: string }
        const lvl = typeof d.level === 'number' ? (d.level >= 3 ? 'error' : d.level === 2 ? 'warning' : 'info') : String(d.level || 'info')
        const normLvl = lvl === 'error' ? 'error' : lvl === 'warning' ? 'warning' : 'info'
        pushLog(normLvl, d.message || '', d.lineNumber, d.sourceId)
        if (normLvl === 'error') {
          stateVersion++
          broadcastSse('console_error', { message: String(d.message || '').slice(0, 300) })
        }
      } else {
        const lvlNum = Number(args[1]) || 0
        const lvl = lvlNum >= 3 ? 'error' : lvlNum === 2 ? 'warning' : 'info'
        pushLog(lvl, String(args[2] ?? ''), Number(args[3]) || 0, String(args[4] ?? ''))
      }
    }
    const onGone = (_e: unknown, details: { reason?: string }) => {
      pushLog('error', `render-process-gone: ${details?.reason || 'unknown'}`)
      stateVersion++
      broadcastSse('render_gone', { reason: details?.reason })
    }
    wc.on('console-message', onConsole as never)
    wc.on('render-process-gone', onGone as never)
    cleanups.push(() => {
      if (!wc.isDestroyed()) {
        wc.removeListener('console-message', onConsole as never)
        wc.removeListener('render-process-gone', onGone as never)
      }
    })
  }
  for (const w of BrowserWindow.getAllWindows()) attachWindow(w)
  const onNewWindow = (_e: unknown, win: BrowserWindow) => attachWindow(win)
  app.on('browser-window-created', onNewWindow)
  cleanups.push(() => app.removeListener('browser-window-created', onNewWindow))

  // 后台轻量状态观察：自动递增 state_version 并广播 SSE（仅在值变化时读 DOM，避免打扰）
  let polling = false
  const pollTimer = setInterval(() => {
    if (closing || polling) return
    const win = BrowserWindow.getAllWindows()[0]
    if (!win || win.isDestroyed() || win.webContents.isLoading()) return
    polling = true
    win.webContents
      .executeJavaScript(DOM_SIGNATURE_JS, false)
      .then((sig) => {
        const s = String(sig) + '|sync:' + (deps.sync.getState().session?.phase ?? 'idle')
        if (lastDomSignature && s !== lastDomSignature) {
          stateVersion++
          broadcastSse('state_changed', { state_version: stateVersion })
          try {
            const curModalCount = Number(s.split('|')[1])
            if (curModalCount !== lastModalCount) {
              lastModalCount = curModalCount
              broadcastSse('modal_changed', { modal_count: curModalCount })
            }
          } catch {
            // 忽略计数解析异常
          }
        } else if (!lastDomSignature) {
          lastDomSignature = s
        }
        if (lastDomSignature && s !== lastDomSignature) lastDomSignature = s
      })
      .catch(() => undefined)
      .finally(() => {
        polling = false
      })
  }, 300)
  pollTimer.unref?.()

  let resolveReady!: (v: { port: number; url: string; token: string }) => void
  let rejectReady!: (e: unknown) => void
  const ready = new Promise<{ port: number; url: string; token: string }>((res, rej) => {
    resolveReady = res
    rejectReady = rej
  })

  const listen = (port: number, attempt: number) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && attempt < 20) {
        listen(port + 1, attempt + 1)
      } else {
        rejectReady(err)
      }
    })
    server.listen(port, '127.0.0.1', () => {
      boundPort = port
      boundUrl = `http://127.0.0.1:${boundPort}`
      const discovery = {
        app: 'squirrel-pc',
        name: '松鼠密码',
        protocol: PROTOCOL_VERSION,
        version: app.getVersion(),
        instance_id: INSTANCE_ID,
        pid: process.pid,
        host: '127.0.0.1',
        port: boundPort,
        url: boundUrl,
        token,
        manifest_url: `${boundUrl}/agent/manifest`,
        started_at: new Date().toISOString(),
      }
      try {
        fs.writeFileSync(discoveryFile, JSON.stringify(discovery, null, 2), { encoding: 'utf8', mode: 0o600 })
        try {
          fs.chmodSync(discoveryFile, 0o600)
        } catch {
          // Windows 下 chmod 尽力而为
        }
      } catch (e) {
        console.error('[debug-bridge] 发现文件写入失败：', e)
      }
      console.log(`[debug-bridge] 内嵌 AI 接口已启动：${boundUrl}（发现文件：${discoveryFile}）`)
      resolveReady({ port: boundPort, url: boundUrl, token })
    })
  }
  listen(preferredPort, 0)

  return {
    server,
    get port() {
      return boundPort
    },
    get url() {
      return boundUrl
    },
    token,
    ready,
    close: () =>
      new Promise<void>((resolve) => {
        if (closing) return resolve()
        closing = true
        clearInterval(pollTimer)
        for (const fn of cleanups) {
          try {
            fn()
          } catch {
            // 忽略清理异常
          }
        }
        for (const client of sseClients) {
          try {
            client.end()
          } catch {
            // 忽略
          }
        }
        sseClients.clear()
        try {
          if (fs.existsSync(discoveryFile)) {
            const parsed = JSON.parse(fs.readFileSync(discoveryFile, 'utf8')) as { instance_id?: string }
            if (parsed.instance_id === INSTANCE_ID) fs.rmSync(discoveryFile, { force: true })
          }
        } catch {
          // 忽略发现文件清理异常
        }
        try {
          server.close(() => resolve())
          server.closeIdleConnections?.()
          server.closeAllConnections?.()
        } catch {
          resolve()
        }
      }),
  }
}
