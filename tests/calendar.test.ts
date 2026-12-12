import { describe, expect, it } from 'vitest'
import { buildWeek } from '../src/calendar'
import { normalizeWork, type ScheduleWork } from '../src/schedule'
import type { Program } from '../src/types'

const now = new Date('2026-09-28T03:00:00Z')

let nextProgramId = 1

function program(startedAt: string, name: string, episodeId?: number): Program {
  return {
    annictId: nextProgramId++, startedAt, rebroadcast: false, channel: { annictId: 1, name },
    episode: episodeId === undefined ? null : { annictId: episodeId },
  }
}

function work(programs: Program[], overrides: Partial<ScheduleWork> = {}): ScheduleWork {
  return {
    ...normalizeWork({
      annictId: 1,
      title: '検証用',
      media: 'TV',
      officialSiteUrl: null,
      seasonName: 'AUTUMN',
      programs: { nodes: programs, pageInfo: { hasNextPage: false, endCursor: null } },
    }),
    ...overrides,
  }
}

describe('buildWeek', () => {
  it('does not treat the last registered schedule as the end of the series', () => {
    const days = buildWeek([work([program('2026-09-21T12:00:00Z', 'Netflix')])], null, now)
    expect(days.flatMap((day) => day.entries.map((entry) => [day.dateLabel, entry.status, entry.estimatedFromLabel]))).toEqual([
      ['9/28', 'estimated', '9/21'],
    ])
  })

  it('shows different times on the same weekday as separate entries', () => {
    const days = buildWeek([work([
      program('2026-09-29T14:00:00Z', 'Prime Video'),
      program('2026-09-28T15:00:00Z', 'Netflix'),
    ])], null, now)
    const tuesday = days.find((day) => day.dateLabel === '9/29')!
    expect(tuesday.entries.map((entry) => [entry.time, entry.services[0].key, entry.isLate])).toEqual([
      ['00:00', 'netflix', false],
      ['23:00', 'prime-video', true],
    ])
  })

  it('groups near-simultaneous services and shows their time range', () => {
    const days = buildWeek([work([
      program('2026-09-28T15:15:00Z', 'Netflix'),
      program('2026-09-28T15:30:00Z', 'Prime Video'),
      program('2026-09-28T16:00:00Z', 'ABEMA'),
    ])], null, now)
    const entries = days.find((day) => day.dateLabel === '9/29')!.entries
    expect(entries.map((entry) => [entry.time, entry.services.length, entry.isLate])).toEqual([
      ['00:15–00:30', 2, false],
      ['01:00', 1, true],
    ])
  })

  it('keeps the earlier slot on a day even when the later service first registered earlier', () => {
    const days = buildWeek([work([
      program('2026-09-28T16:30:00Z', 'ABEMA'),
      program('2026-07-01T16:30:00Z', 'ABEMA'),
      program('2026-09-28T15:00:00Z', 'Netflix'),
    ])], null, now)
    expect(days.find((day) => day.dateLabel === '9/29')!.entries.map((entry) => [entry.time, entry.isLate])).toEqual([
      ['00:00', false],
      ['01:30', true],
    ])
  })

  it('allows a short schedule gap but hides a service after fourteen days', () => {
    const recent = buildWeek([work([program('2026-09-14T12:00:00Z', 'Netflix')])], null, now)
    expect(recent.flatMap((day) => day.entries)).toHaveLength(1)
    const stale = buildWeek([work([program('2026-09-13T12:00:00Z', 'Netflix')])], null, now)
    expect(stale.flatMap((day) => day.entries)).toHaveLength(0)
  })

  it('keeps the true earliest slot when a simulcast crosses midnight', () => {
    const days = buildWeek([work([
      program('2026-09-28T16:00:00Z', 'Prime Video'),
      program('2026-09-28T14:00:00Z', 'Netflix'),
    ])], null, now)
    expect(days.flatMap((day) => day.entries.map((entry) => [day.dateLabel, entry.isLate]))).toEqual([
      ['9/28', false],
      ['9/29', true],
    ])
  })

  it('does not display a service before its first registered day', () => {
    const upcoming = buildWeek([work([program('2026-10-02T12:00:00Z', 'Netflix')])], null, now)
    expect(upcoming.flatMap((day) => day.entries.map((entry) => entry.premiereLabel))).toEqual(['10/2'])
    const later = buildWeek([work([program('2026-10-09T12:00:00Z', 'Netflix')])], null, now)
    expect(later.flatMap((day) => day.entries)).toHaveLength(0)
  })

  it('keeps only the earlier airing when channels of one service repeat an episode across midnight', () => {
    const days = buildWeek([work([
      program('2026-09-29T14:30:00Z', 'ABEMAビデオ'),
      program('2026-09-29T14:30:00Z', 'Prime Video'),
      program('2026-09-29T15:00:00Z', 'ABEMAアニメ'),
    ])], null, now)
    expect(days.flatMap((day) => day.entries.map((entry) => [day.dateLabel, entry.time, entry.services.map((s) => s.key)]))).toEqual([
      ['9/29', '23:30', ['abema', 'prime-video']],
    ])
  })

  it('keeps consecutive episodes on one channel and airings more than a day apart', () => {
    const days = buildWeek([work([
      program('2026-09-29T12:00:00Z', 'ABEMAアニメ'),
      program('2026-09-29T13:00:00Z', 'ABEMAアニメ'),
      program('2026-09-30T14:00:00Z', 'ABEMAビデオ'),
    ])], null, now)
    expect(days.flatMap((day) => day.entries.map((entry) => [day.dateLabel, entry.time]))).toEqual([
      ['9/29', '21:00'], ['9/29', '22:00'], ['9/30', '23:00'],
    ])
  })

  it('does not estimate another week when the merged later airing is the confirmed final', () => {
    const first = program('2026-09-22T14:30:00Z', 'ABEMAビデオ')
    const repeat = program('2026-09-22T15:00:00Z', 'ABEMAアニメ')
    const entries = (finalProgramIds: number[]) =>
      buildWeek([work([first, repeat], { finalProgramIds })], null, now).flatMap((day) => day.entries)
    expect(entries([])).toHaveLength(1)
    expect(entries([repeat.annictId!])).toHaveLength(0)
  })

  it.each([
    ['known', [11, 11, 12]],
    ['unknown', [undefined, undefined, undefined]],
  ])('keeps a following episode after merging a repeat (%s episodes)', (_, [a, b, c]) => {
    const days = buildWeek([work([
      program('2026-09-29T14:30:00Z', 'ABEMAビデオ', a),
      program('2026-09-29T15:00:00Z', 'ABEMAアニメ', b),
      program('2026-09-29T16:00:00Z', 'ABEMAアニメ', c),
    ])], null, now)
    expect(days.flatMap((day) => day.entries.map((entry) => [day.dateLabel, entry.time]))).toEqual([
      ['9/29', '23:30'], ['9/30', '01:00'],
    ])
  })

  it('does not merge airings known to be different episodes', () => {
    const days = buildWeek([work([
      program('2026-09-29T14:30:00Z', 'ABEMAビデオ', 11),
      program('2026-09-29T16:00:00Z', 'ABEMAアニメ', 12),
    ])], null, now)
    expect(days.flatMap((day) => day.entries.map((entry) => [day.dateLabel, entry.time]))).toEqual([
      ['9/29', '23:30'], ['9/30', '01:00'],
    ])
  })

  it.each([
    ['known', [11, 12, 12]],
    ['unknown', [undefined, undefined, undefined]],
  ])('does not estimate after a final repeated behind consecutive episodes (%s episodes)', (_, [a, b, c]) => {
    const repeat = program('2026-09-22T14:00:00Z', 'ABEMAアニメ', c)
    const programs = [
      program('2026-09-22T12:00:00Z', 'ABEMAビデオ', a),
      program('2026-09-22T13:00:00Z', 'ABEMAビデオ', b),
      repeat,
    ]
    const entries = (finalProgramIds: number[]) =>
      buildWeek([work(programs, { finalProgramIds })], null, now).flatMap((day) => day.entries)
    expect(entries([]).map((entry) => entry.time)).toEqual(['22:00'])
    expect(entries([repeat.annictId!])).toHaveLength(0)
  })
})
