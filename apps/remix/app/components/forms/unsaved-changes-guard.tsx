import { useEffect, useState } from 'react';

import { Trans } from '@lingui/react/macro';
import { useBeforeUnload, useBlocker } from 'react-router';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@documenso/ui/primitives/alert-dialog';

export type UnsavedChangesGuardProps = {
  when: boolean;
};

export const UnsavedChangesGuard = ({ when }: UnsavedChangesGuardProps) => {
  const blocker = useBlocker(when);
  const [isOpen, setIsOpen] = useState(false);

  useBeforeUnload((event) => {
    if (!when) {
      return;
    }

    event.preventDefault();
    event.returnValue = '';
  });

  useEffect(() => {
    setIsOpen(blocker.state === 'blocked');
  }, [blocker.state]);

  const handleStay = () => {
    blocker.reset();
    setIsOpen(false);
  };

  const handleLeave = () => {
    blocker.proceed();
    setIsOpen(false);
  };

  return (
    <AlertDialog open={isOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <Trans>Discard unsaved changes?</Trans>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <Trans>If you leave now, your unsaved changes will be lost.</Trans>
          </AlertDialogDescription>
        </AlertDialogHeader>

        <AlertDialogFooter>
          <AlertDialogCancel onClick={handleStay}>
            <Trans>Stay on page</Trans>
          </AlertDialogCancel>
          <AlertDialogAction onClick={handleLeave}>
            <Trans>Leave page</Trans>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
