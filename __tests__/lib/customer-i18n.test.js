// =============================================================================
// اختبارات وحدة lib/customer-i18n.ts — أمان قوالب البريد
// =============================================================================

const {
  emailBookingConfirmed,
  emailInvoiceReady,
  emailPaymentReceived,
} = require('../../lib/customer-i18n');

const XSS_ADDRESS = '<img src=x onerror=alert(1)>';
const XSS_NAME = '<script>alert(1)</script>Evil';

describe('emailBookingConfirmed — هروب قيم المستخدم', () => {
  const html = emailBookingConfirmed(
    'en',
    XSS_NAME,
    {
      id: 42,
      pickupAddress: XSS_ADDRESS,
      dropoffAddress: 'Station <b>Central</b>',
      pickupTime: new Date('2026-07-01T10:00:00').toISOString(),
      passengers: '<iframe>2</iframe>',
      vehicleType: '<span>Sedan</span>',
      price: 150,
    },
  ).html;

  test('عنوان الالتقاط مهروب', () => {
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x');
  });

  test('اسم العميل مهروب في التحية', () => {
    expect(html).not.toContain('<script>alert(1)</script>Evil');
    expect(html).toContain('&lt;script&gt;');
  });

  test('الوجهة/المركبة/الركاب مهروبة', () => {
    expect(html).not.toContain('Station <b>Central</b>');
    expect(html).toContain('Station &lt;b&gt;Central&lt;/b&gt;');
    expect(html).not.toContain('<iframe>2</iframe>');
    expect(html).not.toContain('<span>Sedan</span>');
  });
});

describe('emailInvoiceReady — نص الاستحقاق', () => {
  test('النص يطابق قاعدة البيانات (14 يوماً لا 8)', () => {
    const ar = emailInvoiceReady('ar', 'Test', { bookingId: 1, price: 100 }, '').html;
    const dk = emailInvoiceReady('dk', 'Test', { bookingId: 1, price: 100 }, '').html;
    const en = emailInvoiceReady('en', 'Test', { bookingId: 1, price: 100 }, '').html;
    expect(ar).toContain('14');
    expect(dk).toContain('14');
    expect(en).toContain('14 days');
    expect(en).not.toContain('8 days');
  });

  test('الاسم مهروب في الفاتورة الجاهزة', () => {
    const html = emailInvoiceReady('en', XSS_NAME, { bookingId: 1, price: 100 }, '').html;
    expect(html).not.toContain('<script>alert(1)</script>Evil');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('emailPaymentReceived — هروب الاسم', () => {
  const html = emailPaymentReceived(
    'en',
    XSS_NAME,
    { amount: 100, method: 'card', transactionId: 'tx_1' },
    '',
  ).html;

  test('الاسم مهروب', () => {
    expect(html).not.toContain('<script>alert(1)</script>Evil');
    expect(html).toContain('&lt;script&gt;');
  });

  test('رقم المعاملة كما هو (قيمة من النظام)', () => {
    expect(html).toContain('tx_1');
  });
});
