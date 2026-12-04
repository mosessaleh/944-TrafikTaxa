import puppeteer from 'puppeteer';
import fs from 'fs';
import path from 'path';
import { makeT } from './site-dictionary';

const esc = (s: any) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function generateKreditnotaPdf(
  payout: any,
  partner: any,
  company: any
): Promise<Buffer> {
  const t = makeT('dk');

  let logoBase64 = '';
  try {
    const logoPath = path.join(process.cwd(), 'public', 'logo944Taxi.png');
    logoBase64 = fs.readFileSync(logoPath).toString('base64');
  } catch {
    logoBase64 = '';
  }

  const companyName = company?.brandName || '944 Taxi';
  const companyStreet = company?.addressStreet || '';
  const companyCity = [company?.addressPostalCode, company?.addressCity].filter(Boolean).join(' ');
  const companyCvr = company?.companyCvr || '';
  const companyPhone = company?.contactPhone || '';
  const companyEmail = company?.contactEmail || '';

  const partnerName = partner?.comName || '';
  const partnerAddress = partner?.comAddress || '';
  const partnerCvr = partner?.cvr || '';

  const kreditnota = `KN-${payout.period}`;
  const today = new Date().toLocaleDateString('da-DK');
  const payDate = payout.dueDate || new Date(payout.paidAt).toLocaleDateString('da-DK');
  const netAmount = Number(payout.netAmount).toFixed(2);

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
  body { font-family: Arial, sans-serif; color: #1f2937; font-size: 12px; margin: 0; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; }
  .company { font-size: 14px; font-weight: bold; line-height: 1.5; }
  .muted { color: #6b7280; font-size: 11px; line-height: 1.5; }
  .right { text-align: right; }
  .title { font-size: 16px; font-weight: bold; margin-top: 6px; }
  .total { font-size: 18px; font-weight: bold; margin-top: 4px; }
  .divider { border-top: 1px solid #d1d5db; margin: 16px 0; }
  .partner { margin: 8px 0 4px; line-height: 1.6; }
  table { width: 100%; border-collapse: collapse; margin-top: 16px; }
  th { background: #1f2937; color: #fff; padding: 8px; text-align: left; font-size: 11px; }
  td { padding: 8px; border-bottom: 1px solid #e5e7eb; }
  td:last-child, th:last-child { text-align: right; }
  .net td { font-weight: bold; }
  .footer { margin-top: 40px; border-top: 1px solid #d1d5db; padding-top: 8px; color: #9ca3af; font-size: 10px; line-height: 1.6; }
</style></head><body>
  <div class="header">
    <div class="company">
      ${esc(companyName)}<br/>
      ${esc(companyStreet)}<br/>
      ${esc(companyCity)}<br/>
      CVR: ${esc(companyCvr)}
    </div>
    <div class="right">
      ${logoBase64 ? `<img src="data:image/png;base64,${logoBase64}" width="120" />` : ''}
      <div class="title">${esc(t('partner.payouts.pdfTitle'))}</div>
      <div class="muted">${esc(t('partner.payouts.pdfKreditnota'))}: ${esc(kreditnota)}</div>
      <div class="muted">${esc(t('partner.payouts.pdfToday'))}: ${esc(today)}</div>
      <div class="muted">${esc(t('partner.payouts.pdfDate'))}: ${esc(payDate)}</div>
      <div class="total">${esc(netAmount)} DKK</div>
    </div>
  </div>
  <div class="divider"></div>
  <div class="partner">
    <div class="muted">${esc(t('partner.payouts.pdfPartner'))}</div>
    <div style="font-weight:bold;">${esc(partnerName)}</div>
    ${partnerAddress ? `<div>${esc(partnerAddress)}</div>` : ''}
    ${partnerCvr ? `<div>CVR: ${esc(partnerCvr)}</div>` : ''}
  </div>
  <table>
    <tr><th>${esc(t('partner.payouts.pdfDesc'))}</th><th>${esc(t('partner.payouts.pdfAmount'))}</th></tr>
    <tr><td>${esc(t('partner.payouts.grossEarnings'))}</td><td>${esc(Number(payout.grossEarnings).toFixed(2))} DKK</td></tr>
    <tr><td>${esc(t('partner.payouts.cashCollected'))}</td><td>-${esc(Number(payout.cashEarnings || 0).toFixed(2))} DKK</td></tr>
    <tr><td>${esc(t('partner.payouts.commission'))} (${esc(Number(payout.commissionRate).toFixed(0))}%)</td><td>-${esc(Number(payout.commissionAmount).toFixed(2))} DKK</td></tr>
    ${Number(payout.settlementFee || 0) > 0 ? `<tr><td>${esc(t('partner.payouts.settlementFee'))}</td><td>-${esc(Number(payout.settlementFee).toFixed(2))} DKK</td></tr>` : ''}
    <tr class="net"><td>${esc(t('partner.payouts.pdfNet'))}</td><td>${esc(netAmount)} DKK</td></tr>
  </table>
  <div class="footer">
    ${esc(companyName)} · ${esc([companyStreet, companyCity].filter(Boolean).join(', '))}<br/>
    CVR: ${esc(companyCvr)} · ${esc(companyPhone)} · ${esc(companyEmail)}
  </div>
</body></html>`;

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 30000 });
    const pdfBuffer = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '15mm', right: '15mm', bottom: '15mm', left: '15mm' },
    });
    return Buffer.from(pdfBuffer);
  } finally {
    await browser.close();
  }
}
