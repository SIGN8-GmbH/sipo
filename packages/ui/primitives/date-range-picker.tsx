import * as React from 'react';

import { CalendarIcon, XIcon } from 'lucide-react';
import type { DateRange } from 'react-day-picker';

import { cn } from '../lib/utils';
import { Button } from './button';
import { Calendar } from './calendar';
import { Popover, PopoverContent, PopoverTrigger } from './popover';

export type DateRangePickerProps = {
  dateFrom?: Date;
  dateTo?: Date;
  onSelect: (dateFrom?: Date, dateTo?: Date) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
};

const formatDate = (date: Date): string =>
  date.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });

export const DateRangePicker = ({
  dateFrom,
  dateTo,
  onSelect,
  placeholder = 'All dates',
  disabled = false,
  className,
}: DateRangePickerProps) => {
  const [open, setOpen] = React.useState(false);

  const selected: DateRange = { from: dateFrom, to: dateTo };

  const label = React.useMemo(() => {
    if (dateFrom && dateTo) {
      return `${formatDate(dateFrom)} – ${formatDate(dateTo)}`;
    }

    if (dateFrom) {
      return `From ${formatDate(dateFrom)}`;
    }

    return placeholder;
  }, [dateFrom, dateTo, placeholder]);

  const onRangeSelect = (range: DateRange | undefined) => {
    onSelect(range?.from, range?.to);
  };

  const onClear = (e: React.MouseEvent) => {
    e.stopPropagation();
    onSelect(undefined, undefined);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          disabled={disabled}
          className={cn('max-w-[280px] justify-start font-normal text-muted-foreground', className)}
        >
          <CalendarIcon className="mr-2 h-4 w-4 shrink-0" />
          <span className="truncate">{label}</span>
          {(dateFrom || dateTo) && (
            <XIcon
              className="ml-auto h-3 w-3 shrink-0 opacity-50 hover:opacity-100"
              onClick={onClear}
            />
          )}
        </Button>
      </PopoverTrigger>

      <PopoverContent className="w-auto p-0" align="start">
        <Calendar
          mode="range"
          selected={selected}
          onSelect={onRangeSelect}
          disabled={{ after: new Date() }}
          initialFocus
        />
      </PopoverContent>
    </Popover>
  );
};
