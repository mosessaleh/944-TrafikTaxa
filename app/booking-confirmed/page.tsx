"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";

const WHATSAPP_NUMBER = process.env.NEXT_PUBLIC_WHATSAPP_NUMBER || "4526444944";

type Status = "confirming" | "success" | "failed";

function BookingConfirmedContent() {
  const searchParams = useSearchParams();
  const bookingId = searchParams.get("id");
  const sessionId = searchParams.get("session_id");
  const token = searchParams.get("token");
  const [status, setStatus] = useState<Status>("confirming");

  useEffect(() => {
    if (!bookingId || !sessionId) {
      setStatus("failed");
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        const res = await fetch("/api/payments/stripe/confirm-whatsapp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ bookingId: Number(bookingId), sessionId }),
        });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (res.ok && (data.ok || data.alreadyPaid)) {
          setStatus("success");
        } else {
          setStatus("failed");
        }
      } catch {
        if (!cancelled) setStatus("failed");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [bookingId, sessionId]);

  return (
    <div className="max-w-md mx-auto p-6">
      <div className="bg-white rounded-2xl shadow-lg p-8 text-center">
        {status === "confirming" && (
          <>
            <div className="text-6xl mb-4">⏳</div>
            <h1 className="text-2xl font-bold mb-2">Processing payment…</h1>
            <p className="text-gray-600 mb-4">
              We are confirming your payment
              {bookingId ? ` for booking #${bookingId}` : ""}. This may take a moment.
            </p>
          </>
        )}

        {status === "success" && (
          <>
            <div className="text-6xl mb-4">✅</div>
            <h1 className="text-2xl font-bold mb-2 text-green-800">Payment successful</h1>
            <p className="text-gray-600 mb-6">
              Your booking{bookingId ? ` #${bookingId}` : ""} is confirmed and a driver is
              being assigned.
            </p>
            <a
              href={`https://wa.me/${WHATSAPP_NUMBER}`}
              className="block w-full bg-green-500 text-white py-3 px-6 rounded-xl hover:bg-green-600"
            >
              Return to WhatsApp
            </a>
          </>
        )}

        {status === "failed" && (
          <>
            <div className="text-6xl mb-4">⚠️</div>
            <h1 className="text-2xl font-bold mb-2 text-red-700">Unable to confirm payment</h1>
            <p className="text-gray-600 mb-6">
              We couldn&apos;t verify your payment automatically. Please contact us so we can
              confirm your booking.
            </p>
            <a
              href={`https://wa.me/${WHATSAPP_NUMBER}`}
              className="block w-full bg-green-500 text-white py-3 px-6 rounded-xl hover:bg-green-600"
            >
              Contact us on WhatsApp
            </a>
          </>
        )}
      </div>
    </div>
  );
}

export default function BookingConfirmedPage() {
  return (
    <Suspense
      fallback={
        <div className="max-w-md mx-auto p-6">
          <div className="bg-white rounded-2xl shadow-lg p-8 text-center">Loading…</div>
        </div>
      }
    >
      <BookingConfirmedContent />
    </Suspense>
  );
}
