import { describe, expect, it } from 'vitest'
import { generateStrongPassword } from './password'

describe('随机密码生成器', () => {
  it('默认 20 位且同时包含大小写字母、数字、符号', () => {
    for (let i = 0; i < 50; i++) {
      const pw = generateStrongPassword()
      expect(pw).toHaveLength(20)
      expect(pw).toMatch(/[A-Z]/)
      expect(pw).toMatch(/[a-z]/)
      expect(pw).toMatch(/[0-9]/)
      expect(pw).toMatch(/[^A-Za-z0-9]/)
    }
  })

  it('长度边界收敛到 8–64，且样本不重复', () => {
    expect(generateStrongPassword(2)).toHaveLength(8)
    expect(generateStrongPassword(999)).toHaveLength(64)
    const set = new Set(Array.from({ length: 200 }, () => generateStrongPassword()))
    expect(set.size).toBe(200)
  })
})
