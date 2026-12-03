"use client";

import { QRCodeSVG } from 'qrcode.react';

export default function WhatsAppQR({
  value,
  size = 168,
}: {
  value: string;
  size?: number;
}) {
  return (
    <QRCodeSVG
      value={value}
      size={size}
      level="M"
      bgColor="#ffffff"
      fgColor="#0f172a"
      marginSize={0}
    />
  );
}
