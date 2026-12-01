import { randomBytes } from 'node:crypto'

import {
  decryptCredential,
  encryptCredential,
  isEncryptedCredential,
  parseMasterKeys,
} from './credential-vault'

function makeKeyBase64(byteSeed: number): string {
  return Buffer.alloc(32, byteSeed).toString('base64')
}

describe('credential-vault', () => {
  describe('parseMasterKeys', () => {
    it('未配置或空白字符串返回空映射', () => {
      expect(parseMasterKeys(undefined).size).toBe(0)
      expect(parseMasterKeys('').size).toBe(0)
      expect(parseMasterKeys('   ').size).toBe(0)
    })

    it('支持逗号分隔多密钥配置', () => {
      const k1 = makeKeyBase64(0x11)
      const k2 = makeKeyBase64(0x22)
      const keys = parseMasterKeys(`k1:${k1}, k2:${k2}`)

      expect(keys.size).toBe(2)
      expect(keys.get('k1')).toEqual(Buffer.alloc(32, 0x11))
      expect(keys.get('k2')).toEqual(Buffer.alloc(32, 0x22))
    })

    it('支持 JSON 对象格式多密钥配置', () => {
      const k1 = makeKeyBase64(0x31)
      const k2 = makeKeyBase64(0x42)
      const keys = parseMasterKeys(JSON.stringify({ 'prod-v1': k1, 'prod-v2': k2 }))

      expect(keys.size).toBe(2)
      expect(keys.get('prod-v1')).toEqual(Buffer.alloc(32, 0x31))
      expect(keys.get('prod-v2')).toEqual(Buffer.alloc(32, 0x42))
    })

    it('非 32 字节、非标准 base64 或重复 kid 立即失败且错误不回显密钥原文', () => {
      const shortSecret = Buffer.alloc(16, 0x55).toString('base64')
      const longSecret = Buffer.alloc(48, 0x66).toString('base64')
      const dirtySecret = `${makeKeyBase64(0x77).slice(0, 42)}!*`
      const validSecret = makeKeyBase64(0x88)

      for (const bad of [
        `k1:${shortSecret}`,
        `k1:${longSecret}`,
        `k1:${dirtySecret}`,
        `k1:${validSecret},k1:${validSecret}`,
        `{"k1":"${shortSecret}"}`,
        `{"k1":"not-valid-json`,
        `[1,2,3]`,
        `k1:${validSecret},`,
        `only-secret-no-colon-${validSecret}`,
      ]) {
        let caught: Error | undefined
        try {
          parseMasterKeys(bad)
        }
        catch (err) {
          caught = err as Error
        }
        expect(caught).toBeInstanceOf(Error)
        expect(caught!.message).not.toContain(shortSecret)
        expect(caught!.message).not.toContain(longSecret)
        expect(caught!.message).not.toContain(dirtySecret)
        expect(caught!.message).not.toContain(validSecret)
      }
    })
  })

  describe('加解密、轮换、撤销与防篡改', () => {
    it('支持随机 IV 加密、格式识别与准确解密（含空字符串和 UTF-8）', () => {
      const keys = parseMasterKeys(`k1:${makeKeyBase64(0x10)}`)
      const secretToken = 'sk-provider-super-secret-token-中文-987654'

      const c1 = encryptCredential(secretToken, 'k1', keys)
      const c2 = encryptCredential(secretToken, 'k1', keys)

      expect(isEncryptedCredential(c1)).toBe(true)
      expect(isEncryptedCredential(secretToken)).toBe(false)
      expect(c1).not.toBe(c2)

      const parts = c1.split(':')
      expect(parts).toHaveLength(6)
      expect(parts[0]).toBe('enc')
      expect(parts[1]).toBe('v1')
      expect(parts[2]).toBe('k1')
      expect(Buffer.from(parts[3], 'base64')).toHaveLength(12)
      expect(Buffer.from(parts[4], 'base64')).toHaveLength(16)

      expect(decryptCredential(c1, keys)).toBe(secretToken)
      expect(decryptCredential(c2, keys)).toBe(secretToken)

      const emptyEncrypted = encryptCredential('', 'k1', keys)
      expect(decryptCredential(emptyEncrypted, keys)).toBe('')
    })

    it('支持多 kid 平滑轮换并在撤销旧 kid 后解密立即失败', () => {
      const k1 = makeKeyBase64(0x01)
      const k2 = makeKeyBase64(0x02)

      const initialKeys = parseMasterKeys(`k1:${k1}`)
      const oldCipher = encryptCredential('token-created-under-k1', 'k1', initialKeys)

      // 轮换期：同时保留 k1 和 k2，激活密钥切换为 k2
      const rotatedKeys = parseMasterKeys(`k1:${k1},k2:${k2}`)
      const newCipher = encryptCredential('token-created-under-k2', 'k2', rotatedKeys)

      expect(decryptCredential(oldCipher, rotatedKeys)).toBe('token-created-under-k1')
      expect(decryptCredential(newCipher, rotatedKeys)).toBe('token-created-under-k2')

      // 撤销 k1 后仅保留 k2：旧密文解密必须失败，新密文正常解密
      const revokedKeys = parseMasterKeys(`k2:${k2}`)
      expect(() => decryptCredential(oldCipher, revokedKeys)).toThrow(/k1/)
      expect(decryptCredential(newCipher, revokedKeys)).toBe('token-created-under-k2')
    })

    it('篡改密文、IV 或 authTag 时被完整拦截且错误消息与栈不泄漏密钥或明文', () => {
      const rawKey = randomBytes(32).toString('base64')
      const keys = parseMasterKeys(`k1:${rawKey}`)
      const secret = 'my-ultra-sensitive-api-token-xyz'
      const encrypted = encryptCredential(secret, 'k1', keys)
      const [prefix, ver, kid, ivB64, tagB64, cipherB64] = encrypted.split(':')

      const flipFirstByte = (b64: string) => {
        const buf = Buffer.from(b64, 'base64')
        buf[0] ^= 0xFF
        return buf.toString('base64')
      }

      const tamperedCases = [
        `${prefix}:${ver}:${kid}:${ivB64}:${flipFirstByte(tagB64)}:${cipherB64}`,
        `${prefix}:${ver}:${kid}:${flipFirstByte(ivB64)}:${tagB64}:${cipherB64}`,
        `${prefix}:${ver}:${kid}:${ivB64}:${tagB64}:${flipFirstByte(cipherB64)}`,
        `${prefix}:${ver}:${kid}:${ivB64}:${tagB64}`,
        `${prefix}:${ver}:unknown-kid:${ivB64}:${tagB64}:${cipherB64}`,
      ]

      for (const badCipher of tamperedCases) {
        let caught: Error | undefined
        try {
          decryptCredential(badCipher, keys)
        }
        catch (err) {
          caught = err as Error
        }
        expect(caught).toBeInstanceOf(Error)
        expect(caught!.message).not.toContain(secret)
        expect(caught!.message).not.toContain(rawKey)
        expect(caught!.stack ?? '').not.toContain(secret)
        expect(caught!.stack ?? '').not.toContain(rawKey)
      }
    })

    it('非密文默认拒绝，仅在显式允许明文兼容模式时直接返回原文', () => {
      const keys = parseMasterKeys(`k1:${makeKeyBase64(0x99)}`)
      const plain = 'legacy-plaintext-token'

      let caught: Error | undefined
      try {
        decryptCredential(plain, keys)
      }
      catch (err) {
        caught = err as Error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught!.message).not.toContain(plain)

      expect(decryptCredential(plain, keys, { allowPlaintext: true })).toBe(plain)
    })

    it('加密时未找到 activeKid 抛脱敏错误且不泄漏明文', () => {
      const keys = parseMasterKeys(`k1:${makeKeyBase64(0xAA)}`)
      const secret = 'secret-plaintext-should-not-leak'

      let caught: Error | undefined
      try {
        encryptCredential(secret, 'missing-kid', keys)
      }
      catch (err) {
        caught = err as Error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught!.message).toContain('missing-kid')
      expect(caught!.message).not.toContain(secret)
      expect(caught!.stack ?? '').not.toContain(secret)
    })
  })
})
