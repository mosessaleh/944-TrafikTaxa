"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";

const WHATSAPP_NUMBER = process.env.NEXT_PUBLIC_WHATSAPP_NUMBER || "4526444944";

function BookingCancelledContent() {
  const searchParams = useSearchParams();
  const bookingId = searchParams.get("id");

  return (
    <div className="max-w-md mx-auto p-6">
      <div className="bg-white rounded-2xl shadow-lg p-8 text-center">
        <div className="text-6xl mb-4">❌</div>
        <h1 className="text-2xl font-bold mb-2">Payment cancelled</h1>
        <p className="text-gray-600 mb-6">
          Your payment was not completed
          {bookingId ? ` and booking #${bookingId} is not confirmed` : ""}. You can start a
          new booking on WhatsApp.
        </p>
        <a
          href={`https://wa.me/${WHATSAPP_NUMBER}`}
          className="block w-full bg-green-500 text-white py-3 px-6 rounded-xl hover:bg-green-600"
        >
          Return to WhatsApp
        </a>
      </div>
    </div>
  );
}

export default function BookingCancelledPage() {
  return (
    <Suspense
      fallback={
        <div className="max-w-md mx-auto p-6">
          <div className="bg-white rounded-2xl shadow-lg p-8 text-center">Loading…</div>
        </div>
      }
    >
      <BookingCancelledContent />
    </Suspense>
  );
}
