import { describe, expect, it } from 'vitest'
import { locale } from '@/config/locale.ts'
import { ApiError } from './api.ts'
import { cellToEditable, cellToText, describeCell, errorMessage } from './format.ts'

describe('describeCell', () => {
  it('classifies null, binary, empty and text', () => {
    expect(describeCell(null)).toEqual({ kind: 'null' })
    expect(describeCell({ $bin: '3q2+7w==' })).toEqual({ kind: 'binary', bytes: 4 })
    expect(describeCell({ $bin: 'AQI=' })).toEqual({ kind: 'binary', bytes: 2 })
    // Cut by the server: the size is the whole value's, not what the page holds.
    expect(describeCell({ $bin: 'AQI=', size: 70_000 })).toEqual({ kind: 'binary', bytes: 70_000, shown: 2 })
    expect(cellToText({ $bin: 'AQI=', size: 70_000 })).toBe('[バイナリ 70,000 バイト（先頭 2 バイトのみ読み込み）]')
    expect(cellToEditable({ $bin: 'AQI=', size: 70_000 })).toBe('')
    expect(describeCell('')).toEqual({ kind: 'text', text: '', empty: true })
    expect(describeCell(42)).toEqual({ kind: 'text', text: '42', empty: false })
    expect(describeCell(true)).toEqual({ kind: 'text', text: 'true', empty: false })
    expect(describeCell({ $text: 'abc', length: 70000 })).toEqual({ kind: 'truncated', text: 'abc', length: 70000 })
  })
})

describe('cellToText / cellToEditable', () => {
  it('renders NULL and binary placeholders in Japanese', () => {
    expect(cellToText(null)).toBe('NULL')
    expect(cellToText({ $bin: 'qg==' })).toContain('1 バイト')
    expect(cellToText('x')).toBe('x')
    expect(cellToText({ $text: 'abc', length: 70000 })).toBe('abc（全 70,000 文字のうち先頭のみ表示）')
  })

  it('never puts NULL/binary/truncated text into an editor as text', () => {
    expect(cellToEditable(null)).toBe('')
    expect(cellToEditable({ $bin: 'qg==' })).toBe('')
    expect(cellToEditable({ $text: 'abc', length: 70000 })).toBe('')
    expect(cellToEditable(3.5)).toBe('3.5')
  })
})

describe('errorMessage', () => {
  it('shows the message of an Error, of a plain object that only has one, and the text of anything else', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom')
    expect(errorMessage({ message: 'only a message' })).toBe('only a message')
    expect(errorMessage({ message: 42 })).toBe('[object Object]')
    expect(errorMessage('plain text')).toBe('plain text')
    expect(errorMessage(undefined)).toBe('undefined')
  })

  it('reports an unreachable server as a network problem and keeps a bare upstream status', () => {
    expect(errorMessage(new ApiError(0, { code: 'INTERNAL', message: 'Failed to fetch' }))).toBe(locale.errors.NETWORK)
    expect(errorMessage(new ApiError(502, { code: 'INTERNAL', message: 'HTTP 502' }))).toBe(
      `${locale.errors.NETWORK}: HTTP 502`
    )
    // Any other status is an answer from something that is up.
    expect(errorMessage(new ApiError(500, { code: 'INTERNAL', message: 'HTTP 500' }))).toBe(
      `${locale.errors.INTERNAL}: HTTP 500`
    )
    // Self-explanatory codes drop the English echo.
    expect(errorMessage(new ApiError(429, { code: 'RATE_LIMITED', message: 'Too many login attempts' }))).toBe(
      locale.errors.RATE_LIMITED
    )
  })

  it('names a refused one-time code instead of calling it an internal error', () => {
    expect(errorMessage(new ApiError(401, { code: 'SECOND_FACTOR_INVALID', message: 'That code is not valid' }))).toBe(
      'コードが正しくありません（使用済み・期限切れを含みます）'
    )
  })

  it('maps API error codes to localized text with detail', () => {
    expect(errorMessage({ code: 'AUTH_FAILED', message: 'x', detail: 'Access denied' })).toBe(
      '認証に失敗しました: Access denied'
    )
    expect(errorMessage({ code: 'KEY_MISMATCH', message: 'm' })).toContain('一意に特定')
    expect(errorMessage(new Error('boom'))).toBe('boom')
    expect(errorMessage({ code: 'PERMISSION_DENIED', message: 'x', detail: 'denied', nativeCode: '42501' })).toBe(
      'この操作に必要な権限がデータベースユーザーにありません: denied [42501]'
    )
  })
})
