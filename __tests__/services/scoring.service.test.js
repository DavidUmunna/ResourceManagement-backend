'use strict';

const {
  lateDays,
  taskScore,
  taskComponent,
  roleKpiScore,
  scorecard,
  band,
  _calendarDays,
} = require('../../services/scoring.service');

// ─── helpers ────────────────────────────────────────────────────────────────

const D = (iso) => new Date(iso);

function makeTask(overrides = {}) {
  return {
    dueDate: D('2026-10-10'),
    submittedAt: D('2026-10-10'),
    reopenCount: 0,
    size: 'M',
    review: { rating: 4 },
    extension: null,
    legacy: false,
    ...overrides,
  };
}

const DEFAULT_BANDS = [
  { name: 'Exceeds', min: 85 },
  { name: 'Meets',   min: 65 },
  { name: 'Below',   min: 0  },
];

// ─── _calendarDays ───────────────────────────────────────────────────────────

describe('_calendarDays', () => {
  it('same day → 0', () => {
    expect(_calendarDays(D('2026-10-10'), D('2026-10-10'))).toBe(0);
  });

  it('one day apart → 1', () => {
    expect(_calendarDays(D('2026-10-10'), D('2026-10-11'))).toBe(1);
  });

  it('rounds up partial days', () => {
    const from = D('2026-10-10T00:00:00Z');
    const to   = D('2026-10-11T12:00:00Z');
    expect(_calendarDays(from, to)).toBe(2);
  });

  it('negative interval → 0', () => {
    expect(_calendarDays(D('2026-10-11'), D('2026-10-10'))).toBe(0);
  });

  it('null input → 0', () => {
    expect(_calendarDays(null, D('2026-10-10'))).toBe(0);
  });
});

// ─── lateDays ────────────────────────────────────────────────────────────────

describe('lateDays', () => {
  it('submitted on the due date → 0', () => {
    expect(lateDays(makeTask())).toBe(0);
  });

  it('submitted one day early → 0', () => {
    expect(lateDays(makeTask({ submittedAt: D('2026-10-09') }))).toBe(0);
  });

  it('submitted 1 day late → 1', () => {
    expect(lateDays(makeTask({ submittedAt: D('2026-10-11') }))).toBe(1);
  });

  it('submitted 2 days late → 2', () => {
    expect(lateDays(makeTask({ submittedAt: D('2026-10-12') }))).toBe(2);
  });

  it('submitted 5 days late → 5', () => {
    expect(lateDays(makeTask({ submittedAt: D('2026-10-15') }))).toBe(5);
  });

  it('approved extension → late measured from new due date', () => {
    const task = makeTask({
      dueDate: D('2026-10-10'),
      submittedAt: D('2026-10-13'),
      extension: { requestedDue: D('2026-10-12'), status: 'approved' },
    });
    expect(lateDays(task)).toBe(1);
  });

  it('pending extension → original due date applies', () => {
    const task = makeTask({
      dueDate: D('2026-10-10'),
      submittedAt: D('2026-10-13'),
      extension: { requestedDue: D('2026-10-12'), status: 'pending' },
    });
    expect(lateDays(task)).toBe(3);
  });

  it('rejected extension → original due date applies', () => {
    const task = makeTask({
      dueDate: D('2026-10-10'),
      submittedAt: D('2026-10-13'),
      extension: { requestedDue: D('2026-10-15'), status: 'rejected' },
    });
    expect(lateDays(task)).toBe(3);
  });

  it('approved blocker covering full late window → 0 late days', () => {
    const task = makeTask({
      dueDate: D('2026-10-10'),
      submittedAt: D('2026-10-13'),
    });
    const blockers = [{ status: 'approved', flaggedAt: D('2026-10-10'), resolvedAt: D('2026-10-13') }];
    expect(lateDays(task, { blockers })).toBe(0);
  });

  it('approved blocker covering part of late window → reduced', () => {
    const task = makeTask({
      dueDate: D('2026-10-10'),
      submittedAt: D('2026-10-15'), // 5 days late
    });
    const blockers = [{ status: 'approved', flaggedAt: D('2026-10-10'), resolvedAt: D('2026-10-12') }]; // 2 days
    expect(lateDays(task, { blockers })).toBe(3);
  });

  it('rejected blocker → no reduction', () => {
    const task = makeTask({
      dueDate: D('2026-10-10'),
      submittedAt: D('2026-10-13'),
    });
    const blockers = [{ status: 'rejected', flaggedAt: D('2026-10-10'), resolvedAt: D('2026-10-13') }];
    expect(lateDays(task, { blockers })).toBe(3);
  });

  it('approved leave overlapping late window → reduced', () => {
    const task = makeTask({
      dueDate: D('2026-10-10'),
      submittedAt: D('2026-10-15'), // 5 days late
    });
    const leave = [{ status: 'Approved', startDate: D('2026-10-11'), endDate: D('2026-10-13') }]; // 2 days
    expect(lateDays(task, { leave })).toBe(3);
  });

  it('approved leave entirely before due date → no reduction', () => {
    const task = makeTask({
      dueDate: D('2026-10-10'),
      submittedAt: D('2026-10-13'),
    });
    const leave = [{ status: 'Approved', startDate: D('2026-10-05'), endDate: D('2026-10-09') }];
    expect(lateDays(task, { leave })).toBe(3);
  });

  it('overlapping blocker + leave days both deducted', () => {
    const task = makeTask({
      dueDate: D('2026-10-10'),
      submittedAt: D('2026-10-17'), // 7 days late
    });
    const blockers = [{ status: 'approved', flaggedAt: D('2026-10-11'), resolvedAt: D('2026-10-13') }]; // 2 days
    const leave    = [{ status: 'Approved', startDate: D('2026-10-14'), endDate: D('2026-10-16') }];     // 2 days
    expect(lateDays(task, { blockers, leave })).toBe(3);
  });

  it('never returns negative late days', () => {
    const task = makeTask({
      dueDate: D('2026-10-10'),
      submittedAt: D('2026-10-11'), // 1 day late
    });
    const blockers = [{ status: 'approved', flaggedAt: D('2026-10-10'), resolvedAt: D('2026-10-15') }]; // 5 days > lateness
    expect(lateDays(task, { blockers })).toBe(0);
  });

  it('no submittedAt → 0', () => {
    expect(lateDays(makeTask({ submittedAt: null }))).toBe(0);
  });
});

// ─── taskScore ───────────────────────────────────────────────────────────────

describe('taskScore', () => {
  it('on time, rating 5, no reopens → 100', () => {
    const r = taskScore(makeTask({ review: { rating: 5 } }));
    expect(r.quality).toBe(100);
    expect(r.timeliness).toBe(100);
    expect(r.lateDays).toBe(0);
    expect(r.total).toBe(100);
  });

  it('on time, rating 1 → quality 20, timeliness 100, total 52', () => {
    const r = taskScore(makeTask({ review: { rating: 1 } }));
    expect(r.quality).toBe(20);
    expect(r.timeliness).toBe(100);
    expect(r.total).toBeCloseTo(52); // 0.6*20 + 0.4*100
  });

  it('1 day late → timeliness 70', () => {
    const r = taskScore(makeTask({ submittedAt: D('2026-10-11'), review: { rating: 5 } }));
    expect(r.timeliness).toBe(70);
    expect(r.lateDays).toBe(1);
    expect(r.total).toBeCloseTo(88); // 0.6*100 + 0.4*70
  });

  it('2 days late → timeliness 70', () => {
    const r = taskScore(makeTask({ submittedAt: D('2026-10-12'), review: { rating: 5 } }));
    expect(r.timeliness).toBe(70);
  });

  it('3 days late → timeliness 40', () => {
    const r = taskScore(makeTask({ submittedAt: D('2026-10-13'), review: { rating: 5 } }));
    expect(r.timeliness).toBe(40);
    expect(r.lateDays).toBe(3);
    expect(r.total).toBeCloseTo(76); // 0.6*100 + 0.4*40
  });

  it('1 reopen → -5 from total', () => {
    const r = taskScore(makeTask({ review: { rating: 5 }, reopenCount: 1 }));
    expect(r.total).toBeCloseTo(95);
  });

  it('many reopens → total floored at 0', () => {
    const r = taskScore(makeTask({ review: { rating: 1 }, reopenCount: 20 }));
    // 0.6*20 + 0.4*100 - 5*20 = 52 - 100 = -48 → 0
    expect(r.total).toBe(0);
  });

  it('rating 3, 3+ days late, 2 reopens → 42', () => {
    const task = makeTask({
      submittedAt: D('2026-10-15'), // 5 days late
      review: { rating: 3 },
      reopenCount: 2,
    });
    // 0.6*60 + 0.4*40 - 5*2 = 36+16-10 = 42
    expect(taskScore(task).total).toBeCloseTo(42);
  });
});

// ─── taskComponent ───────────────────────────────────────────────────────────

describe('taskComponent', () => {
  const scored = (size, total) => ({ size, legacy: false, score: { total } });

  it('fewer than minTasks → null', () => {
    expect(taskComponent([scored('M', 80), scored('M', 90)], 3)).toBeNull();
  });

  it('exactly minTasks → produces a score', () => {
    expect(taskComponent([scored('M', 80), scored('M', 90), scored('M', 70)], 3)).not.toBeNull();
  });

  it('equal sizes → plain average', () => {
    expect(taskComponent([scored('M', 80), scored('M', 90), scored('M', 70)], 3)).toBeCloseTo(80);
  });

  it('S=1, M=3, L=5 size weights', () => {
    // (60*1 + 100*3 + 80*5) / (1+3+5) = 760/9
    expect(taskComponent([scored('S', 60), scored('M', 100), scored('L', 80)], 3)).toBeCloseTo(760 / 9);
  });

  it('legacy tasks excluded', () => {
    const tasks = [
      { size: 'M', legacy: true,  score: { total: 100 } },
      { size: 'M', legacy: false, score: { total: 70 } },
      { size: 'M', legacy: false, score: { total: 80 } },
    ];
    expect(taskComponent(tasks, 3)).toBeNull();
  });

  it('tasks with null score excluded', () => {
    const tasks = [
      { size: 'M', legacy: false, score: null },
      { size: 'M', legacy: false, score: { total: 70 } },
      { size: 'M', legacy: false, score: { total: 80 } },
    ];
    expect(taskComponent(tasks, 3)).toBeNull();
  });

  it('unknown size defaults to M weight', () => {
    const tasks = [scored('XL', 60), scored('M', 90), scored('M', 90)];
    // all weight 3 → (60+90+90)/3 = 80
    expect(taskComponent(tasks, 3)).toBeCloseTo(80);
  });
});

// ─── roleKpiScore ─────────────────────────────────────────────────────────────

describe('roleKpiScore', () => {
  it('higher: value at target → 100', () => {
    expect(roleKpiScore(50, 50, 'higher')).toBe(100);
  });

  it('higher: value above target → capped at 100', () => {
    expect(roleKpiScore(60, 50, 'higher')).toBe(100);
  });

  it('higher: value at half target → 50', () => {
    expect(roleKpiScore(25, 50, 'higher')).toBeCloseTo(50);
  });

  it('lower: value at target → 100', () => {
    expect(roleKpiScore(5, 5, 'lower')).toBe(100);
  });

  it('lower: value below target → capped at 100', () => {
    expect(roleKpiScore(3, 5, 'lower')).toBe(100);
  });

  it('lower: value at double target → 50', () => {
    expect(roleKpiScore(10, 5, 'lower')).toBeCloseTo(50);
  });

  it('null value → 0', () => {
    expect(roleKpiScore(null, 50, 'higher')).toBe(0);
  });

  it('zero target → 0 for higher-is-better metrics', () => {
    expect(roleKpiScore(10, 0, 'higher')).toBe(0);
  });

  it('zero lower-is-better target → 100 only when the value is also zero', () => {
    expect(roleKpiScore(0, 0, 'lower')).toBe(100);
    expect(roleKpiScore(1, 0, 'lower')).toBe(0);
  });
});

// ─── scorecard ───────────────────────────────────────────────────────────────

describe('scorecard', () => {
  it('all null scores → null', () => {
    expect(scorecard([{ weight: 50, score: null }, { weight: 50, score: null }])).toBeNull();
  });

  it('equal weights → plain average', () => {
    expect(scorecard([{ weight: 50, score: 80 }, { weight: 50, score: 60 }])).toBeCloseTo(70);
  });

  it('null component excluded, remaining weights scale up', () => {
    // tasks 20% null; roleKpi 40%=75, manager 30%=90, conduct 10%=80
    // (40*75 + 30*90 + 10*80) / 80 = 6500/80 = 81.25
    const result = scorecard([
      { key: 'tasks',   weight: 20, score: null },
      { key: 'roleKpi', weight: 40, score: 75 },
      { key: 'manager', weight: 30, score: 90 },
      { key: 'conduct', weight: 10, score: 80 },
    ]);
    expect(result).toBeCloseTo(81.25);
  });

  it('single component → that score', () => {
    expect(scorecard([{ weight: 100, score: 72 }])).toBeCloseTo(72);
  });

  it('empty array → null', () => {
    expect(scorecard([])).toBeNull();
  });
});

// ─── band ─────────────────────────────────────────────────────────────────────

describe('band', () => {
  it('85 → Exceeds', () => expect(band(85, DEFAULT_BANDS)).toBe('Exceeds'));
  it('84 → Meets',   () => expect(band(84, DEFAULT_BANDS)).toBe('Meets'));
  it('65 → Meets',   () => expect(band(65, DEFAULT_BANDS)).toBe('Meets'));
  it('64 → Below',   () => expect(band(64, DEFAULT_BANDS)).toBe('Below'));
  it('0 → Below',    () => expect(band(0,  DEFAULT_BANDS)).toBe('Below'));
  it('100 → Exceeds',() => expect(band(100, DEFAULT_BANDS)).toBe('Exceeds'));

  it('null score → null', () => {
    expect(band(null, DEFAULT_BANDS)).toBeNull();
  });

  it('no matching band → null', () => {
    expect(band(50, [{ name: 'Elite', min: 90 }])).toBeNull();
  });

  it('works regardless of band array order', () => {
    const shuffled = [DEFAULT_BANDS[2], DEFAULT_BANDS[0], DEFAULT_BANDS[1]];
    expect(band(85, shuffled)).toBe('Exceeds');
    expect(band(64, shuffled)).toBe('Below');
  });
});
