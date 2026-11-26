// =============================================================================
// اختبارات وحدة lib/complaint-helpers.ts — دوال نظام الشكاوى
// =============================================================================

const {
  parseComplaintConversation,
  computeSlaDeadlineHours,
  normalizeComplaintIds,
  isValidComplaintStatus,
  isValidComplaintAction,
} = require('../../lib/complaint-helpers');

describe('parseComplaintConversation — الصيغتان (JSON جديد / نص قديم)', () => {
  test('مصفوفة JSON → مصفوفة', () => {
    expect(parseComplaintConversation('["Me: hi","Admin: hello"]')).toEqual(['Me: hi', 'Admin: hello']);
  });

  test('نص قديم عادي → مصفوفة أحادية', () => {
    expect(parseComplaintConversation('Driver was rude')).toEqual(['Driver was rude']);
  });

  test('نص JSON غير مصفوفة → مصفوفة أحادية بالنص الأصلي', () => {
    expect(parseComplaintConversation('{"a":1}')).toEqual(['{"a":1}']);
  });

  test('null/undefined → مصفوفة فارغة (بلا استثناء)', () => {
    expect(parseComplaintConversation(null)).toEqual([]);
    expect(parseComplaintConversation(undefined)).toEqual([]);
  });

  test('مصفوفة فعلاً (من Json column) → سلاسل', () => {
    expect(parseComplaintConversation(['Me: x', 42])).toEqual(['Me: x', '42']);
  });
});

describe('computeSlaDeadlineHours — قاعدة SLA', () => {
  test('high → 4 ساعات', () => expect(computeSlaDeadlineHours('high')).toBe(4));
  test('medium → 24 ساعة', () => expect(computeSlaDeadlineHours('medium')).toBe(24));
  test('low/أخرى/غائبة → 72 ساعة', () => {
    expect(computeSlaDeadlineHours('low')).toBe(72);
    expect(computeSlaDeadlineHours('other')).toBe(72);
    expect(computeSlaDeadlineHours(null)).toBe(72);
    expect(computeSlaDeadlineHours(undefined)).toBe(72);
  });
});

describe('normalizeComplaintIds — تعقيم المعرفات', () => {
  test('أرقام صحيحة موجبة فقط، بلا تكرار', () => {
    expect(normalizeComplaintIds([1, '2', 1, 2.5, -1, 0, 'abc', null, 3])).toEqual([1, 2, 3]);
  });

  test('غير مصفوفة → فارغة', () => {
    expect(normalizeComplaintIds('1,2')).toEqual([]);
    expect(normalizeComplaintIds(null)).toEqual([]);
  });

  test('سقف أقصى لعدد المعرفات', () => {
    const ids = Array.from({ length: 600 }, (_, i) => i + 1);
    expect(normalizeComplaintIds(ids).length).toBe(500);
  });
});

describe('التحقق من الحالات والأفعال', () => {
  test('حالات الشكوى المسموحة', () => {
    expect(isValidComplaintStatus('OPEN')).toBe(true);
    expect(isValidComplaintStatus('CLOSED')).toBe(true);
    expect(isValidComplaintStatus('ACCEPTED')).toBe(true);
    expect(isValidComplaintStatus('DELETED')).toBe(false);
    expect(isValidComplaintStatus(null)).toBe(false);
  });

  test('أفعال SLA المسموحة', () => {
    expect(isValidComplaintAction('escalate')).toBe(true);
    expect(isValidComplaintAction('extend_sla')).toBe(true);
    expect(isValidComplaintAction('delete')).toBe(false);
    expect(isValidComplaintAction(null)).toBe(false);
  });
});
