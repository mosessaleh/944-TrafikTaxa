import Image from 'next/image';

export default function LoadingSpinner({
  size = 120,
  label,
  className = '',
}: {
  size?: number;
  label?: string;
  className?: string;
}) {
  const imageSize = Math.round(size * 0.56);

  return (
    <div className={`inline-flex flex-col items-center justify-center gap-4 ${className}`}>
      <div className="relative" style={{ width: size, height: size }}>
        <div
          className="absolute inset-0 animate-spin rounded-full border-4 border-slate-200 border-t-amber-400"
          style={{ animationDuration: '0.9s' }}
          aria-hidden="true"
        />
        <div className="absolute inset-0 flex items-center justify-center">
          <div className="relative" style={{ width: imageSize, height: imageSize }}>
            <Image
              src="/loading.png"
              alt=""
              fill
              sizes={`${imageSize}px`}
              className="object-contain drop-shadow-sm"
              priority
            />
          </div>
        </div>
      </div>
      {label && <p className="text-sm text-slate-600">{label}</p>}
    </div>
  );
}
