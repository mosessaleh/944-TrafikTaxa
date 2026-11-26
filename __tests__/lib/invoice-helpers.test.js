// =============================================================================
// اختبارات وحدة lib/invoice-helpers.ts — عرض الفواتير
// =============================================================================

const { escapeHtml, resolveInvoiceDueDate } = require('../../lib/invoice-helpers');

describe('escapeHtml — هروب قيم المستخدم في فاتورة HTML', () => {
  test('يحيد وسوم XSS في العناوين والأسماء', () => {
    const input = '<img src=x onerror="alert(1)"> & "quoted" \'sq\'';
    const output = escapeHtml(input);
    expect(output).not.toContain('<img');
    expect(output).toContain('&lt;img');
    expect(output).toContain('&amp;');
    expect(output).toContain('&quot;');
    expect(output).toContain('&#39;');
  });

  test('null/undefined → نص فارغ آمن', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
  });

  test('النصوص العادية تبقى كما هي', () => {
    expect(escapeHtml('Københavns Lufthavn 2770')).toBe('Københavns Lufthavn 2770');
  });
});

describe('resolveInvoiceDueDate — تاريخ الاستحقاق من قاعدة البيانات', () => {
  test('extendedDueDate يسبق dueDate (التمديد المتأخر)', () => {
    const extended = new Date('2026-08-15T00:00:00Z');
    const due = new Date('2026-08-10T00:00:00Z');
    const result = resolveInvoiceDueDate({ dueDate: due, extendedDueDate: extended });
    expect(result.getTime()).toBe(extended.getTime());
  });

  test('بلا تمديد → dueDate من قاعدة البيانات', () => {
    const due = new Date('2026-08-10T00:00:00Z');
    const result = resolveInvoiceDueDate({ dueDate: due, extendedDueDate: null });
    expect(result.getTime()).toBe(due.getTime());
  });

  test('بلا فاتورة في القاعدة → fallback بعدد الأيام', () => {
    const before = new Date();
    const result = resolveInvoiceDueDate(null, 8);
    const expected = new Date(before.getTime() + 8 * 24 * 60 * 60 * 1000);
    expect(Math.abs(result.getTime() - expected.getTime()) < 60000).toBe(true);
  });

  test('قيمة غير صالحة تُتجاهل وتقع على ما بعدها', () => {
    const due = new Date('2026-08-10T00:00:00Z');
    const result = resolveInvoiceDueDate({ dueDate: 'not-a-date', extendedDueDate: null });
    expect(result instanceof Date).toBe(true);
    // fallback ≈ الآن + 8 أيام
    expect(result.getTime()).toBeGreaterThan(Date.now() + 7 * 24 * 60 * 60 * 1000);
  });
});
