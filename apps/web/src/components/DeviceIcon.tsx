import { Laptop, Smartphone, Tablet } from 'lucide-react';
import type { DeviceType } from '@swiftdrop/core';

export function DeviceIcon({
  type,
  className = 'h-5 w-5',
}: {
  type: DeviceType;
  className?: string;
}) {
  if (type === 'phone') return <Smartphone className={className} />;
  if (type === 'tablet') return <Tablet className={className} />;
  return <Laptop className={className} />;
}
