import { zodResolver } from '@hookform/resolvers/zod';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { Trans } from '@lingui/react/macro';
import { useForm } from 'react-hook-form';
import { z } from 'zod';

import { authClient } from '@documenso/auth/client';
import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { cn } from '@documenso/ui/lib/utils';
import { Button } from '@documenso/ui/primitives/button';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@documenso/ui/primitives/form/form';
import { Input } from '@documenso/ui/primitives/input';
import { useToast } from '@documenso/ui/primitives/use-toast';

const ZLoginEmailEntrySchema = z.object({
  email: z.string().email().min(1),
});

type TLoginEmailEntrySchema = z.infer<typeof ZLoginEmailEntrySchema>;

export type LoginEmailEntryFormProps = {
  className?: string;
  initialEmail?: string;
};

export const LoginEmailEntryForm = ({ className, initialEmail }: LoginEmailEntryFormProps) => {
  const { _ } = useLingui();
  const { toast } = useToast();

  const form = useForm<TLoginEmailEntrySchema>({
    values: { email: initialEmail ?? '' },
    resolver: zodResolver(ZLoginEmailEntrySchema),
  });

  const isSubmitting = form.formState.isSubmitting;

  const onSubmit = async ({ email }: TLoginEmailEntrySchema) => {
    try {
      const { orgUrl } = await authClient.login.resolveOrganisation({ email });

      window.location.href = `/o/${encodeURIComponent(orgUrl)}/signin`;
    } catch (err) {
      const error = AppError.parseError(err);

      if (error.code === AppErrorCode.NOT_FOUND) {
        form.setError('email', {
          type: 'manual',
          message: _(msg`Email not recognised. Contact your administrator.`),
        });
        return;
      }

      toast({
        title: _(msg`Unable to sign in`),
        description: _(msg`We encountered an unknown error while signing you in. Please try again.`),
        variant: 'destructive',
      });
    }
  };

  return (
    <Form {...form}>
      <form
        className={cn('flex w-full flex-col gap-y-4', className)}
        onSubmit={form.handleSubmit(onSubmit)}
      >
        <fieldset className="flex w-full flex-col gap-y-4" disabled={isSubmitting}>
          <FormField
            control={form.control}
            name="email"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  <Trans>Email</Trans>
                </FormLabel>

                <FormControl>
                  <Input type="email" autoComplete="email" {...field} />
                </FormControl>

                <FormMessage />
              </FormItem>
            )}
          />

          <Button
            type="submit"
            size="lg"
            loading={isSubmitting}
            className="dark:bg-documenso dark:hover:opacity-90"
          >
            {isSubmitting ? <Trans>Signing in...</Trans> : <Trans>Continue</Trans>}
          </Button>
        </fieldset>
      </form>
    </Form>
  );
};
