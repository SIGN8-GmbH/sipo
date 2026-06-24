import { motion } from 'framer-motion';
import { Monitor, MoonStar, Sun } from 'lucide-react';
import { Theme, useTheme } from 'remix-themes';

import { useIsMounted } from '@documenso/lib/client-only/hooks/use-is-mounted';

type ThemeSwitcherProps = {
  compact?: boolean;
};

export const ThemeSwitcher = ({ compact = false }: ThemeSwitcherProps) => {
  const [theme, setTheme] = useTheme();
  const isMounted = useIsMounted();

  const buttonClass = compact
    ? 'relative z-10 flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground'
    : 'relative z-10 flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground';

  const iconClass = compact ? 'h-3.5 w-3.5' : 'h-5 w-5';

  return (
    <div className="flex items-center gap-x-1 rounded-full bg-muted p-1">
      <button
        aria-label="Switch to light theme"
        className={buttonClass}
        onClick={() => setTheme(Theme.LIGHT)}
      >
        {isMounted && theme === Theme.LIGHT && (
          <motion.div
            className="absolute inset-0 rounded-full bg-background mix-blend-color-burn"
            layoutId="selected-theme"
          />
        )}
        <Sun className={iconClass} />
      </button>

      <button
        aria-label="Switch to dark theme"
        className={buttonClass}
        onClick={() => setTheme(Theme.DARK)}
      >
        {isMounted && theme === Theme.DARK && (
          <motion.div
            className="absolute inset-0 rounded-full bg-background mix-blend-exclusion"
            layoutId="selected-theme"
          />
        )}

        <MoonStar className={iconClass} />
      </button>

      <button
        aria-label="Switch to system theme"
        className={buttonClass}
        onClick={() => setTheme(null)}
      >
        {isMounted && theme === null && (
          <motion.div
            className="absolute inset-0 rounded-full bg-background mix-blend-exclusion"
            layoutId="selected-theme"
          />
        )}
        <Monitor className={iconClass} />
      </button>
    </div>
  );
};
