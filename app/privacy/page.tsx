import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Privacy Policy | 944 Trafik',
  description: 'How 944 Trafik collects, uses and protects your personal data in accordance with GDPR.',
};

export default function PrivacyPage() {
  return (
    <div className="min-h-screen pt-20 pb-8">
      <div className="mx-auto max-w-4xl px-4 sm:px-6 lg:px-8">
        <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-8">
          <h1 className="text-3xl font-bold text-slate-800 mb-4">Privacy Policy</h1>
          <p className="text-slate-500 text-sm mb-8">
            Last updated: {new Date().toLocaleDateString('en-US', {
              year: 'numeric',
              month: 'long',
              day: 'numeric'
            })}
          </p>

          <div className="prose prose-slate max-w-none">
            <section className="mb-8">
              <h2 className="text-2xl font-semibold text-slate-800 mb-4">1. Data Controller</h2>
              <p className="text-slate-600 mb-4">
                944 Trafik is the data controller responsible for the processing of your personal data described in
                this policy.
              </p>
              <ul className="text-slate-600 space-y-2">
                <li>• <strong>Company:</strong> 944 Trafik</li>
                <li>• <strong>Website:</strong> https://944taxi.com</li>
                <li>• <strong>Email:</strong> trafik@944.dk</li>
              </ul>
            </section>

            <section className="mb-8">
              <h2 className="text-2xl font-semibold text-slate-800 mb-4">2. Data We Collect</h2>
              <p className="text-slate-600 mb-4">
                We only collect the personal data that is necessary to provide our taxi booking service. This includes:
              </p>
              <ul className="text-slate-600 mb-4 space-y-2">
                <li>• <strong>Account data:</strong> name, phone number, email address, and login credentials.</li>
                <li>• <strong>Booking data:</strong> pickup and dropoff addresses, scheduled times, number of passengers and luggage, and any notes you provide.</li>
                <li>• <strong>Location data:</strong> GPS location used for pickup routing, driver dispatch, and service quality.</li>
                <li>• <strong>Payment data:</strong> payment method details and transaction history, processed securely by our payment providers.</li>
                <li>• <strong>Communication data:</strong> messages exchanged with our support or through WhatsApp.</li>
              </ul>
            </section>

            <section className="mb-8">
              <h2 className="text-2xl font-semibold text-slate-800 mb-4">3. Purpose and Legal Basis</h2>
              <p className="text-slate-600 mb-4">
                We process your personal data for the following purposes, based on the legal grounds of the General
                Data Protection Regulation (GDPR):
              </p>
              <ul className="text-slate-600 mb-4 space-y-2">
                <li>• <strong>Performance of a contract</strong> (Art. 6(1)(b)): to handle your account, bookings, and payments.</li>
                <li>• <strong>Legal obligation</strong> (Art. 6(1)(c)): to comply with accounting, tax, and other legal requirements.</li>
                <li>• <strong>Legitimate interest</strong> (Art. 6(1)(f)): to prevent fraud, improve service quality, and ensure the safety of passengers and drivers.</li>
                <li>• <strong>Consent</strong> (Art. 6(1)(a)): where you have given explicit consent, for example for marketing communications.</li>
              </ul>
            </section>

            <section className="mb-8">
              <h2 className="text-2xl font-semibold text-slate-800 mb-4">4. Location Data</h2>
              <p className="text-slate-600 mb-4">
                Location data is essential to our service. It is used to:
              </p>
              <ul className="text-slate-600 mb-4 space-y-2">
                <li>• Dispatch the nearest available driver to your pickup location.</li>
                <li>• Calculate the estimated time of arrival and fare.</li>
                <li>• Ensure the safety and quality of the ride.</li>
              </ul>
              <p className="text-slate-600">
                Location data is processed only while necessary to provide the service and is not shared with
                unauthorised third parties.
              </p>
            </section>

            <section className="mb-8">
              <h2 className="text-2xl font-semibold text-slate-800 mb-4">5. Sharing of Data</h2>
              <p className="text-slate-600 mb-4">
                We share personal data only with trusted service providers that help us operate the service, and only
                to the extent necessary:
              </p>
              <ul className="text-slate-600 mb-4 space-y-2">
                <li>• <strong>Payment providers</strong> (e.g. Stripe, PayPal): to process your payments securely.</li>
                <li>• <strong>Communication platforms</strong> (e.g. Meta/WhatsApp): to send you booking updates and confirmations.</li>
                <li>• <strong>Mapping services</strong> (e.g. Google Maps): for address search and routing.</li>
                <li>• <strong>Email providers</strong>: to send booking confirmations and invoices.</li>
              </ul>
              <p className="text-slate-600">
                We do not sell your personal data. We do not share your data with third parties for their own marketing
                purposes.
              </p>
            </section>

            <section className="mb-8">
              <h2 className="text-2xl font-semibold text-slate-800 mb-4">6. Data Retention</h2>
              <p className="text-slate-600 mb-4">
                We retain personal data only as long as necessary for the purposes described in this policy:
              </p>
              <ul className="text-slate-600 mb-4 space-y-2">
                <li>• Booking and account data is kept while your account is active.</li>
                <li>• Payment and transaction records are kept for the period required by Danish accounting and tax law.</li>
                <li>• Location data is kept only for the short time needed to operate the service.</li>
              </ul>
              <p className="text-slate-600">
                When data is no longer needed, it is securely deleted or anonymised.
              </p>
            </section>

            <section className="mb-8">
              <h2 className="text-2xl font-semibold text-slate-800 mb-4">7. Your Rights</h2>
              <p className="text-slate-600 mb-4">
                Under the GDPR, you have the following rights regarding your personal data:
              </p>
              <ul className="text-slate-600 mb-4 space-y-2">
                <li>• <strong>Right of access:</strong> you may request a copy of the personal data we hold about you.</li>
                <li>• <strong>Right to rectification:</strong> you may request correction of inaccurate data.</li>
                <li>• <strong>Right to erasure:</strong> you may request deletion of your data, subject to legal retention requirements.</li>
                <li>• <strong>Right to restriction:</strong> you may request that we restrict processing in certain cases.</li>
                <li>• <strong>Right to data portability:</strong> you may request your data in a structured, machine-readable format.</li>
                <li>• <strong>Right to object:</strong> you may object to processing based on legitimate interest.</li>
                <li>• <strong>Right to withdraw consent:</strong> where processing is based on consent, you may withdraw it at any time.</li>
              </ul>
              <p className="text-slate-600 mb-4">
                To exercise any of these rights, contact us at trafik@944.dk. We will respond within one month.
              </p>
              <p className="text-slate-600">
                You also have the right to lodge a complaint with the Danish Data Protection Agency
                (Datatilsynet) if you believe your data is being processed unlawfully.
              </p>
            </section>

            <section className="mb-8">
              <h2 className="text-2xl font-semibold text-slate-800 mb-4">8. Security</h2>
              <p className="text-slate-600 mb-4">
                We take appropriate technical and organisational measures to protect your personal data against
                unauthorised access, loss, alteration, or disclosure. This includes:
              </p>
              <ul className="text-slate-600 mb-4 space-y-2">
                <li>• Encryption of data in transit (HTTPS) and at rest where applicable.</li>
                <li>• Restricted access to personal data on a need-to-know basis.</li>
                <li>• Secure handling of payment information by PCI-DSS-compliant providers.</li>
              </ul>
            </section>

            <section className="mb-8">
              <h2 className="text-2xl font-semibold text-slate-800 mb-4">9. Cookies</h2>
              <p className="text-slate-600">
                Our website uses only the cookies that are strictly necessary for the service to function, such as
                session and security cookies. We do not use tracking or advertising cookies without your consent.
              </p>
            </section>

            <section className="mb-8">
              <h2 className="text-2xl font-semibold text-slate-800 mb-4">10. Contact</h2>
              <p className="text-slate-600">
                If you have any questions about this privacy policy or how we process your personal data, please contact
                us at <strong>trafik@944.dk</strong>.
              </p>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
