import {expect} from 'chai'

import {storedConfigJsonSchema} from '../../src/init/schema.js'

// qfg-hbuy.9: the published stored-config JSON schema (`qfg config-schema
// --json-schema`, and the copy `qfg init` can drop into a workspace) must
// describe the SAME `key` constraint the prod qfg-verify hook enforces —
// Policy A (charset `^[A-Za-z0-9._-]+$`, 200-char cap). Before this, the
// schema advertised maxLength:512 + `^[^/\\]+$`, so a key that validated
// green in a customer's editor was then hard-rejected at push time.
describe('storedConfigJsonSchema key property (qfg-hbuy.9)', () => {
  const schema = storedConfigJsonSchema() as {
    properties: {key: {maxLength: number; minLength: number; not: unknown; pattern: string}}
  }
  const key = schema.properties.key

  it('caps key length at Policy A (200), not the old 512', () => {
    expect(key.maxLength).to.equal(200)
  })

  it('uses the Policy A charset pattern, not the old loose ^[^/\\]+$', () => {
    expect(key.pattern).to.equal('^[A-Za-z0-9._-]+$')
  })

  it('keeps the other key invariants (min length, reserved "new")', () => {
    expect(key.minLength).to.equal(1)
    expect(key.not).to.deep.equal({const: 'new'})
  })

  it('pattern accepts conforming keys and rejects charset/length violations', () => {
    const re = new RegExp(key.pattern)
    expect(re.test('my.feature.flag')).to.equal(true)
    expect(re.test('Some-Mixed.Case_KEY')).to.equal(true)
    expect(re.test('my flag')).to.equal(false)
    expect(re.test('a/b')).to.equal(false)
    expect(re.test('feature@v2')).to.equal(false)
  })
})

// qfg-2agi.25: the duration value's description must teach the ISO 8601
// grammar the SDKs parse, not Go-style strings ("30s") that SDKs read as 0.
describe('storedConfigJsonSchema duration value description (qfg-2agi.25)', () => {
  const descriptions = (
    JSON.stringify(storedConfigJsonSchema()).match(/"description":"(?:[^"\\]|\\.)*"/g) ?? []
  ).filter((d) => /duration/i.test(d) && /iso|go-style/i.test(d))

  it('documents ISO 8601 durations and no Go-style examples', () => {
    expect(descriptions.length).to.be.greaterThan(0)
    for (const d of descriptions) {
      expect(d).to.not.match(/Go-style|\b30s\b|\b5m\b|1h30m/)
      expect(d).to.include('PT30S')
      expect(d).to.include('P1DT6H')
    }
  })
})

// qfg-o0t7j: hashByPropertyName is optional with NO default, matching the
// qfg-verify zod schema. Absent (or "") means a fresh random draw on every
// evaluation, so the schema must not tell editors to fill in user.key.
describe('storedConfigJsonSchema weighted_values hashByPropertyName (qfg-o0t7j)', () => {
  const findHashBy = (node: unknown): Array<Record<string, unknown>> => {
    if (!node || typeof node !== 'object') return []
    const found: Array<Record<string, unknown>> = []
    const obj = node as Record<string, unknown>
    const props = obj.properties as Record<string, unknown> | undefined
    if (props && typeof props.hashByPropertyName === 'object') {
      found.push(props.hashByPropertyName as Record<string, unknown>)
    }

    for (const child of Object.values(obj)) found.push(...findHashBy(child))
    return found
  }

  const hashBy = findHashBy(storedConfigJsonSchema())

  it('declares hashByPropertyName on weighted_values', () => {
    expect(hashBy.length).to.be.greaterThan(0)
  })

  it('has no default and is not required', () => {
    for (const h of hashBy) {
      expect(h).to.not.have.property('default')
      expect(h.type).to.equal('string')
    }

    expect(JSON.stringify(storedConfigJsonSchema())).to.not.match(/"required":\[[^\]]*"hashByPropertyName"/)
  })

  it('documents that absent means random', () => {
    for (const h of hashBy) {
      expect(String(h.description)).to.match(/random/i)
    }
  })
})
