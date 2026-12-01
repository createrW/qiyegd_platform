import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const ENCRYPTED_PREFIX = 'enc:v1:'
const CIPHER_ALGORITHM = 'aes-256-gcm'
const MASTER_KEY_BYTES = 32
const IV_BYTES = 12
const AUTH_TAG_BYTES = 16
const KID_PATTERN = /^[\w.-]{1,64}$/
const BASE64_PATTERN = /^[a-z0-9+/]+={0,2}$/i

export interface DecryptCredentialOptions {
  /** 显式允许未带 enc:v1: 前缀的明文兼容返回；默认严格拒绝 */
  allowPlaintext?: boolean
}

function assertValidKid(kid: string): void {
  if (!KID_PATTERN.test(kid)) {
    // 故意不回显原始 kid，避免误将密钥内容填在 kid 位置时泄漏到错误输出
    throw new Error('主密钥 kid 格式非法，仅允许字母、数字、点、下划线和连字符（1-64 字符）')
  }
}

function decodeStrictBase64(encoded: string, allowEmpty = false): Buffer | null {
  if (encoded === '')
    return allowEmpty ? Buffer.alloc(0) : null
  if (encoded.length % 4 !== 0 || !BASE64_PATTERN.test(encoded))
    return null
  const buf = Buffer.from(encoded, 'base64')
  // 规范回环校验，拒绝被 Buffer.from 静默忽略的非法字符或非规范填充
  if (buf.toString('base64') !== encoded)
    return null
  return buf
}

function decodeMasterKeyBase64(encoded: string, kid: string): Buffer {
  const buf = decodeStrictBase64(encoded, false)
  if (!buf || buf.length !== MASTER_KEY_BYTES)
    throw new Error(`主密钥 kid=${kid} 非法：解码后必须为标准 base64 编码的 32 字节密钥`)
  return buf
}

/**
 * 解析主密钥配置字符串，支持 `kid1:base64,kid2:base64` 与 JSON 对象 `{"kid1":"base64"}`。
 * 任一条目格式或长度不合法即 fail-fast 抛错，且错误信息绝不回显密钥原文。
 */
export function parseMasterKeys(raw?: string): Map<string, Buffer> {
  if (raw === undefined || raw.trim() === '')
    return new Map()

  const trimmed = raw.trim()
  const keys = new Map<string, Buffer>()

  if (trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    }
    catch {
      throw new Error('主密钥配置 JSON 解析失败，请检查 RES_MASTER_KEYS 格式')
    }
    if (
      typeof parsed !== 'object'
      || parsed === null
      || Array.isArray(parsed)
      || Object.getPrototypeOf(parsed) !== Object.prototype
    ) {
      throw new Error('主密钥配置必须为 JSON 对象映射')
    }
    for (const [rawKid, rawVal] of Object.entries(parsed)) {
      const kid = rawKid.trim()
      assertValidKid(kid)
      if (typeof rawVal !== 'string')
        throw new Error(`主密钥 kid=${kid} 的值必须为 base64 字符串`)
      if (keys.has(kid))
        throw new Error(`主密钥配置存在重复 kid=${kid}`)
      keys.set(kid, decodeMasterKeyBase64(rawVal.trim(), kid))
    }
    return keys
  }

  const entries = trimmed.split(',')
  for (const rawEntry of entries) {
    const entry = rawEntry.trim()
    if (entry === '')
      throw new Error('主密钥配置存在空条目，请检查 RES_MASTER_KEYS 格式')
    const sepIndex = entry.indexOf(':')
    if (sepIndex <= 0)
      throw new Error('主密钥条目格式非法，应为 <kid>:<base64>')
    const kid = entry.slice(0, sepIndex).trim()
    const encodedKey = entry.slice(sepIndex + 1).trim()
    assertValidKid(kid)
    if (keys.has(kid))
      throw new Error(`主密钥配置存在重复 kid=${kid}`)
    keys.set(kid, decodeMasterKeyBase64(encodedKey, kid))
  }

  return keys
}

export function isEncryptedCredential(value: string): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX)
}

/**
 * 使用指定 activeKid 对应的 32 字节密钥以 AES-256-GCM 加密凭据。
 * 输出格式：enc:v1:<kid>:<iv_b64>:<tag_b64>:<cipher_b64>
 */
export function encryptCredential(
  plaintext: string,
  activeKid: string,
  keys: Map<string, Buffer>,
): string {
  if (typeof plaintext !== 'string')
    throw new Error('凭据加密失败：明文必须为字符串')
  assertValidKid(activeKid)
  const key = keys instanceof Map ? keys.get(activeKid) : undefined
  if (!Buffer.isBuffer(key) || key.length !== MASTER_KEY_BYTES)
    throw new Error(`凭据加密失败：未找到有效的激活主密钥 kid=${activeKid}`)

  try {
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv(CIPHER_ALGORITHM, key, iv)
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    if (tag.length !== AUTH_TAG_BYTES)
      throw new Error('authTag length mismatch')
    return `${ENCRYPTED_PREFIX}${activeKid}:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
  }
  catch {
    throw new Error(`凭据加密失败：kid=${activeKid} 加密过程发生内部错误`)
  }
}

/**
 * 解密 `enc:v1:<kid>:<iv_b64>:<tag_b64>:<cipher_b64>` 格式凭据。
 * 除非显式传入 `{ allowPlaintext: true }`，否则非密文前缀、格式损坏、kid 撤销或认证标签失败均抛脱敏错误。
 */
export function decryptCredential(
  value: string,
  keys: Map<string, Buffer>,
  options?: DecryptCredentialOptions,
): string {
  if (typeof value !== 'string')
    throw new Error('凭据解密失败：输入必须为字符串')

  if (!isEncryptedCredential(value)) {
    if (options?.allowPlaintext === true)
      return value
    throw new Error('凭据解密失败：缺少 enc:v1: 密文前缀')
  }

  const parts = value.split(':')
  if (parts.length !== 6 || parts[0] !== 'enc' || parts[1] !== 'v1')
    throw new Error('凭据解密失败：密文格式损坏')

  const [, , kid, ivB64, tagB64, cipherB64] = parts
  assertValidKid(kid)

  const iv = decodeStrictBase64(ivB64, false)
  const tag = decodeStrictBase64(tagB64, false)
  const ciphertext = decodeStrictBase64(cipherB64, true)
  if (!iv || iv.length !== IV_BYTES || !tag || tag.length !== AUTH_TAG_BYTES || !ciphertext)
    throw new Error(`凭据解密失败：kid=${kid} 密文载荷或认证参数损坏`)

  const key = keys instanceof Map ? keys.get(kid) : undefined
  if (!Buffer.isBuffer(key) || key.length !== MASTER_KEY_BYTES)
    throw new Error(`凭据解密失败：主密钥 kid=${kid} 不存在或已撤销`)

  try {
    const decipher = createDecipheriv(CIPHER_ALGORITHM, key, iv)
    decipher.setAuthTag(tag)
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return decrypted.toString('utf8')
  }
  catch {
    throw new Error(`凭据解密失败：kid=${kid} 完整性校验未通过或密文已损坏`)
  }
}
