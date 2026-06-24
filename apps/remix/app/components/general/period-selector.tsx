import { useMemo } from 'react';

import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { DateTime } from 'luxon';
import { useLocation, useNavigate, useSearchParams } from 'react-router';

import { DateRangePicker } from '@documenso/ui/primitives/date-range-picker';

export const PeriodSelector = () => {
  const { _ } = useLingui();
  const { pathname } = useLocation();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const { dateFrom, dateTo } = useMemo(() => {
    const from = searchParams.get('dateFrom');
    const to = searchParams.get('dateTo');

    return {
      dateFrom: from ? DateTime.fromISO(from).toJSDate() : undefined,
      dateTo: to ? DateTime.fromISO(to).toJSDate() : undefined,
    };
  }, [searchParams]);

  const onSelect = (from?: Date, to?: Date) => {
    if (!pathname) {
      return;
    }

    const params = new URLSearchParams(searchParams.toString());

    if (from) {
      params.set('dateFrom', DateTime.fromJSDate(from).toISODate() ?? '');
    } else {
      params.delete('dateFrom');
    }

    if (to) {
      params.set('dateTo', DateTime.fromJSDate(to).toISODate() ?? '');
    } else {
      params.delete('dateTo');
    }

    void navigate(`${pathname}?${params.toString()}`, { preventScrollReset: true });
  };

  return (
    <DateRangePicker
      dateFrom={dateFrom}
      dateTo={dateTo}
      onSelect={onSelect}
      placeholder={_(msg`All dates`)}
    />
  );
};
