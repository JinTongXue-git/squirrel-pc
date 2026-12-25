const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
const LOWER = 'abcdefghijkmnopqrstuvwxyz'
const DIGITS = '23456789'
const SYMBOLS = '!@#$%^&*()-_=+[]{}?'

/** 使用密码学安全随机数生成强随机密码（默认 20 位，保证四类字符各至少一个并洗牌） */
export function generateStrongPassword(length = 20): string {
  const len = Math.max(8, Math.min(64, Math.floor(Number.isFinite(length) ? length : 20)))
  const all = UPPER + LOWER + DIGITS + SYMBOLS
  const randIndex = (max: number): number => {
    const arr = new Uint32Array(1)
    globalThis.crypto.getRandomValues(arr)
    // 拒绝采样消除取模偏差
    const limit = Math.floor(0x100000000 / max) * max
    let n = arr[0]
    while (n >= limit) {
      globalThis.crypto.getRandomValues(arr)
      n = arr[0]
    }
    return n % max
  }
  const chars = [
    UPPER[randIndex(UPPER.length)],
    LOWER[randIndex(LOWER.length)],
    DIGITS[randIndex(DIGITS.length)],
    SYMBOLS[randIndex(SYMBOLS.length)],
  ]
  while (chars.length < len) chars.push(all[randIndex(all.length)])
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randIndex(i + 1)
    const tmp = chars[i]
    chars[i] = chars[j]
    chars[j] = tmp
  }
  return chars.join('')
}
