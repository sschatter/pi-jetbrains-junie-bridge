import { describe, expect, it } from 'vitest'
import { extractErrorMessage, tryRun, upstreamErrorDetail } from './errors'

describe('extractErrorMessage', () => {
  it.each([
    {
      error: new CauseOnly('outer', new CodedCause('fetch failed', 'ECONNREFUSED', new Error('connection refused'))),
      expected: 'outer — fetch failed — code=ECONNREFUSED — connection refused',
      why: 'joins message, cause, code and inner cause',
    },
    { error: 'nope', expected: 'nope', why: 'stringifies a non-error' },
    { error: null, expected: 'null', why: 'stringifies null' },
    { error: new Error('outer'), expected: 'outer', why: 'omits a missing cause' },
    {
      error: new CauseOnly('outer', new Error('fetch failed')),
      expected: 'outer — fetch failed',
      why: 'omits a missing code and inner cause',
    },
    {
      error: new CauseOnly('outer', new NoMessage()),
      expected: 'outer — NoMessage',
      why: 'stringifies a cause without a message',
    },
    {
      error: new CauseOnly('outer', new NoMessageCoded('ECONNREFUSED', new NoMessage())),
      expected: 'outer — NoMessageCoded — code=ECONNREFUSED — NoMessage',
      why: 'stringifies a cause and inner cause without a message',
    },
    {
      error: new CauseOnly('', new Error('')),
      expected: '',
      why: 'drops empty messages',
    },
  ])('$why', ({ error, expected }) => {
    expect(extractErrorMessage(error)).toBe(expected)
  })
})

describe('upstreamErrorDetail', () => {
  it.each([
    { body: '{"message":"no active licence"}', expected: 'no active licence', why: 'a string message wins' },
    { body: '{"message":""}', expected: '', why: 'an empty message is kept' },
    { body: '{"message":1}', expected: '{"message":1}', why: 'a non-string message falls back to the body' },
    { body: '{"other":1}', expected: '{"other":1}', why: 'an object without message falls back to the body' },
    { body: 'null', expected: 'null', why: 'null falls back to the body' },
    { body: '1', expected: '1', why: 'a non-object falls back to the body' },
    { body: '[]', expected: '[]', why: 'an array falls back to the body' },
    { body: '  not json  ', expected: 'not json', why: 'a non-JSON body is trimmed and kept' },
    { body: '   ', expected: '', why: 'whitespace is trimmed away' },
    { body: 'x'.repeat(250), expected: 'x'.repeat(200), why: 'a raw body is capped at 200 characters' },
    {
      body: JSON.stringify({ message: 'm'.repeat(250) }),
      expected: 'm'.repeat(250),
      why: 'a JSON message is not capped',
    },
  ])('$why', ({ body, expected }) => {
    expect(upstreamErrorDetail(body)).toBe(expected)
  })
})

describe('tryRun', () => {
  it.each([
    { run: () => Promise.resolve(1), expected: { ok: true, value: 1 }, why: 'success is the value' },
    {
      run: () => Promise.reject(new CauseOnly('outer', new Error('inner'))),
      expected: { ok: false, error: 'outer' },
      why: 'an Error keeps its message and drops the cause chain',
    },
    {
      run: () => nonError('nope'),
      expected: { ok: false, error: 'nope' },
      why: 'a non-Error is stringified',
    },
  ])('$why', async ({ run, expected }) => {
    expect(await tryRun(run)).toEqual(expected)
  })
})

class CauseOnly extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause })
  }
}

class CodedCause extends Error {
  readonly code: string
  constructor(message: string, code: string, cause: unknown) {
    super(message, { cause })
    this.code = code
  }
}

class NoMessage extends Error {
  override message = undefined as unknown as string
  constructor() {
    super()
    this.name = 'NoMessage'
  }
}

class NoMessageCoded extends Error {
  override message = undefined as unknown as string
  readonly code: string
  constructor(code: string, cause: unknown) {
    super(undefined, { cause })
    this.name = 'NoMessageCoded'
    this.code = code
  }
}

function nonError(reason: string): Promise<never> {
  // The branch under test is a rejection that is not an Error.
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  return Promise.reject(reason)
}
