import React from 'react';
// Direct named imports of ONLY the flags this app can show (57 presets +
// custom-profile country options, which are a subset). Importing the whole
// namespace pulled every flag on Earth into the bundle (~518 kB JS).
import {
  AE, AR, AT, AU, BR, CA, CH, CL, CN, CY, CZ, DE, DK, FR, GB, IL, IN, IR,
  JP, KR, LU, MX, NL, SE, SG, TR, TW, US, ZA,
} from 'country-flag-icons/react/3x2';
import { Globe } from 'lucide-react';

type FlagComponent = React.ComponentType<React.SVGAttributes<SVGElement>>;

const FLAGS: Record<string, FlagComponent> = {
  AE, AR, AT, AU, BR, CA, CH, CL, CN, CY, CZ, DE, DK, FR, GB, IL, IN, IR,
  JP, KR, LU, MX, NL, SE, SG, TR, TW, US, ZA,
};

interface CountryFlagProps {
  code: string;
  countryName?: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_CLASSES: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'w-5 h-3.5 rounded-[3px]',
  md: 'w-7 h-5 rounded-[4px]',
  lg: 'w-10 h-7 rounded-[5px]',
};

export const CountryFlag: React.FC<CountryFlagProps> = ({
  code,
  countryName,
  size = 'md',
  className = '',
}) => {
  const upper = (code || '').toUpperCase().trim();
  const FlagComp = FLAGS[upper];

  if (!FlagComp) {
    return (
      <span
        title={countryName || upper || 'Global'}
        className={`inline-flex items-center justify-center bg-slate-800 border border-slate-600/60 text-sky-400 shrink-0 ${SIZE_CLASSES[size]} ${className}`}
      >
        <Globe className={size === 'sm' ? 'w-3 h-3' : size === 'lg' ? 'w-4 h-4' : 'w-3.5 h-3.5'} />
      </span>
    );
  }

  return (
    <span
      title={countryName || upper}
      className={`inline-flex overflow-hidden shrink-0 shadow-sm ring-1 ring-white/15 ${SIZE_CLASSES[size]} ${className}`}
    >
      <FlagComp className="w-full h-full object-cover" aria-label={countryName || upper} />
    </span>
  );
};
