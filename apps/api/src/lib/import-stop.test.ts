import { FakeAdapter } from '@tsmyadmin/adapter/testing'
import { describe, expect, it } from 'vitest'
import { EarlyStop, stopImportEarly, trackImport } from './import-stop.ts'

describe('EarlyStop', () => {
  it('stops an import that has not handed its statements over, however often it is asked', () => {
    const early = new EarlyStop()
    expect(early.stop()).toBe(true)
    expect(early.stop()).toBe(true)
    expect(early.handOver()).toBe(false)
    // Once stopped it stays stopped: a second look must not let the statements through.
    expect(early.handOver()).toBe(false)
  })

  it('does not stop one whose statements are running', () => {
    const early = new EarlyStop()
    expect(early.handOver()).toBe(true)
    expect(early.stop()).toBe(false)
    expect(early.handOver()).toBe(true)
  })
})

describe('the imports being read', () => {
  it('stops one by its id, and only while it is tracked', () => {
    const adapter = new FakeAdapter()
    expect(stopImportEarly(adapter, 'a')).toBe(false)
    const { early, forget } = trackImport(adapter, 'a')
    expect(stopImportEarly(adapter, 'b')).toBe(false)
    expect(stopImportEarly(adapter, 'a')).toBe(true)
    expect(early.handOver()).toBe(false)
    forget()
    expect(stopImportEarly(adapter, 'a')).toBe(false)
  })

  it('answers false for one that is running', () => {
    const adapter = new FakeAdapter()
    const { early } = trackImport(adapter, 'a')
    early.handOver()
    expect(stopImportEarly(adapter, 'a')).toBe(false)
  })

  it('keeps the imports of one session out of reach of another', () => {
    const mine = new FakeAdapter()
    const theirs = new FakeAdapter()
    const { early } = trackImport(mine, 'a')
    expect(stopImportEarly(theirs, 'a')).toBe(false)
    expect(early.handOver()).toBe(true)
  })

  it('forgets only its own entry when a later import took the id', () => {
    const adapter = new FakeAdapter()
    const first = trackImport(adapter, 'a')
    const second = trackImport(adapter, 'a')
    first.forget()
    expect(stopImportEarly(adapter, 'a')).toBe(true)
    expect(second.early.handOver()).toBe(false)
    expect(first.early.handOver()).toBe(true)
  })
})
