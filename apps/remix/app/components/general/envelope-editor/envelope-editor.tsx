import { useEffect, useState } from 'react';

import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { motion } from 'framer-motion';
import {
  ArrowLeftIcon,
  CopyPlusIcon,
  DownloadCloudIcon,
  EyeIcon,
  LinkIcon,
  MousePointer,
  SendIcon,
  SettingsIcon,
  Trash2Icon,
  Upload,
  XIcon,
} from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router';
import { Link } from 'react-router';
import { match } from 'ts-pattern';

import { useCurrentEnvelopeEditor } from '@documenso/lib/client-only/providers/envelope-editor-provider';
import { useCurrentEnvelopeRender } from '@documenso/lib/client-only/providers/envelope-render-provider';
import {
  mapSecondaryIdToDocumentId,
  mapSecondaryIdToTemplateId,
} from '@documenso/lib/utils/envelope';
import { AnimateGenericFadeInOut } from '@documenso/ui/components/animate/animate-generic-fade-in-out';
import { Button } from '@documenso/ui/primitives/button';
import { Separator } from '@documenso/ui/primitives/separator';
import { SpinnerBox } from '@documenso/ui/primitives/spinner';

import { DocumentDeleteDialog } from '~/components/dialogs/document-delete-dialog';
import { EnvelopeDistributeDialog } from '~/components/dialogs/envelope-distribute-dialog';
import { EnvelopeDownloadDialog } from '~/components/dialogs/envelope-download-dialog';
import { EnvelopeDuplicateDialog } from '~/components/dialogs/envelope-duplicate-dialog';
import { EnvelopeRedistributeDialog } from '~/components/dialogs/envelope-redistribute-dialog';
import { TemplateDeleteDialog } from '~/components/dialogs/template-delete-dialog';
import { TemplateDirectLinkDialog } from '~/components/dialogs/template-direct-link-dialog';
import { DocumentAttachmentsPopover } from '~/components/general/document/document-attachments-popover';
import { EnvelopeEditorSettingsDialog } from '~/components/general/envelope-editor/envelope-editor-settings-dialog';

import { EnvelopeEditorFieldDragDrop } from './envelope-editor-fields-drag-drop';
import { EnvelopeEditorFieldsPage } from './envelope-editor-fields-page';
import EnvelopeEditorHeader from './envelope-editor-header';
import { MobileSidebarContext } from './envelope-editor-mobile-context';
import { EnvelopeEditorPreviewPage } from './envelope-editor-preview-page';
import { EnvelopeEditorUploadPage } from './envelope-editor-upload-page';
import { EnvelopeRecipientSelector } from './envelope-recipient-selector';

type EnvelopeEditorStep = 'upload' | 'addFields' | 'preview';

const envelopeEditorSteps = [
  {
    id: 'upload',
    order: 1,
    title: msg`Document & Recipients`,
    icon: Upload,
    description: msg`Upload documents and add recipients`,
  },
  {
    id: 'preview',
    order: 2,
    title: msg`Preview`,
    icon: EyeIcon,
    description: msg`Preview the document before sending`,
  },
  {
    id: 'addFields',
    order: 3,
    title: msg`Add Fields`,
    icon: MousePointer,
    description: msg`Place and configure form fields in the document`,
  },
];

export default function EnvelopeEditor() {
  const { t } = useLingui();

  const navigate = useNavigate();

  const {
    envelope,
    isDocument,
    isTemplate,
    isAutosaving,
    flushAutosave,
    relativePath,
    syncEnvelope,
    editorFields,
  } = useCurrentEnvelopeEditor();

  const { currentEnvelopeItem } = useCurrentEnvelopeRender();

  const [searchParams, setSearchParams] = useSearchParams();
  const [isDeleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [isStepLoading, setIsStepLoading] = useState(false);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);

  const [currentStep, setCurrentStep] = useState<EnvelopeEditorStep>(() => {
    const searchParamStep = searchParams.get('step') as EnvelopeEditorStep | undefined;

    // Empty URL param equals upload, otherwise use the step URL param
    if (!searchParamStep) {
      return 'upload';
    }

    const validSteps: EnvelopeEditorStep[] = ['upload', 'addFields', 'preview'];

    if (validSteps.includes(searchParamStep)) {
      return searchParamStep;
    }

    return 'upload';
  });

  const navigateToStep = (step: EnvelopeEditorStep) => {
    setCurrentStep(step);

    void flushAutosave();

    if (!isStepLoading && isAutosaving) {
      setIsStepLoading(true);
    }

    // Update URL params: empty for upload, otherwise set the step
    if (step === 'upload') {
      setSearchParams((prev) => {
        const newParams = new URLSearchParams(prev);
        newParams.delete('step');
        return newParams;
      });
    } else {
      setSearchParams((prev) => {
        const newParams = new URLSearchParams(prev);
        newParams.set('step', step);
        return newParams;
      });
    }
  };

  // Watch the URL params and setStep if the step changes.
  useEffect(() => {
    const stepParam = searchParams.get('step') || envelopeEditorSteps[0].id;

    const foundStep = envelopeEditorSteps.find((step) => step.id === stepParam);

    if (foundStep && foundStep.id !== currentStep) {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
      navigateToStep(foundStep.id as EnvelopeEditorStep);
    }
  }, [searchParams]);

  useEffect(() => {
    if (!isAutosaving) {
      setIsStepLoading(false);
    }
  }, [isAutosaving]);

  const currentStepData =
    envelopeEditorSteps.find((step) => step.id === currentStep) || envelopeEditorSteps[0];

  return (
    <MobileSidebarContext.Provider value={() => setIsMobileSidebarOpen(true)}>
      <div className="h-screen w-screen bg-gray-50 dark:bg-background">
        <EnvelopeEditorHeader />

        {/* Main Content Area */}
        <div className="relative flex h-[calc(100vh-4rem)] w-screen overflow-hidden">
          {/* Mobile sidebar backdrop */}
          {isMobileSidebarOpen && (
            <div
              className="fixed inset-0 top-16 z-30 bg-black/50 md:hidden"
              onClick={() => setIsMobileSidebarOpen(false)}
            />
          )}
          {/* Left Section - Step Navigation */}
          <div
            className={`fixed bottom-0 left-0 top-16 z-40 flex w-[240px] flex-col overflow-y-auto border-r border-border bg-background py-4 transition-transform duration-300 md:relative md:bottom-auto md:left-auto md:top-auto md:z-auto md:w-80 md:flex-shrink-0 md:translate-x-0 ${isMobileSidebarOpen ? 'translate-x-0' : '-translate-x-full'}`}
          >
            {/* Mobile close button */}
            <button
              className="absolute right-3 top-3 rounded-md p-1 text-muted-foreground hover:bg-muted md:hidden"
              onClick={() => setIsMobileSidebarOpen(false)}
              aria-label={t`Close menu`}
            >
              <XIcon className="h-4 w-4" />
            </button>

            {/* Left section step selector. */}
            <div className="px-4">
              <h3 className="flex items-end justify-between text-sm font-semibold text-foreground">
                {isDocument ? <Trans>Document Editor</Trans> : <Trans>Template Editor</Trans>}

                <span className="ml-2 rounded border bg-muted/50 px-2 py-0.5 text-xs text-muted-foreground">
                  <Trans context="The step counter">
                    Step {currentStepData.order}/{envelopeEditorSteps.length}
                  </Trans>
                </span>
              </h3>

              <div className="relative my-4 h-[4px] rounded-md bg-muted">
                <motion.div
                  layout="size"
                  layoutId="document-flow-container-step"
                  className="absolute inset-y-0 left-0 bg-primary"
                  style={{
                    width: `${(100 / envelopeEditorSteps.length) * (currentStepData.order ?? 0)}%`,
                  }}
                />
              </div>

              <div className="space-y-3">
                {envelopeEditorSteps.map((step) => {
                  const Icon = step.icon;
                  const isActive = currentStep === step.id;

                  return (
                    <div
                      key={step.id}
                      className={`cursor-pointer rounded-lg p-3 transition-colors ${
                        isActive
                          ? 'border border-teal-200 bg-teal-50 dark:border-teal-500/20 dark:bg-teal-500/10'
                          : 'border border-gray-200 hover:bg-gray-50 dark:border-gray-400/20 dark:hover:bg-gray-400/10'
                      }`}
                      onClick={() => navigateToStep(step.id as EnvelopeEditorStep)}
                    >
                      <div className="flex items-center space-x-3">
                        <div
                          className={`rounded border p-2 ${
                            isActive
                              ? 'border-teal-200 bg-teal-50 dark:border-teal-500/20 dark:bg-teal-500/10'
                              : 'border-gray-100 bg-gray-100 dark:border-gray-400/20 dark:bg-gray-400/10'
                          }`}
                        >
                          <Icon
                            className={`h-4 w-4 ${isActive ? 'text-teal-600' : 'text-gray-600'}`}
                          />
                        </div>
                        <div>
                          <div
                            className={`text-sm font-medium ${
                              isActive
                                ? 'text-teal-900 dark:text-teal-400'
                                : 'text-foreground dark:text-muted-foreground'
                            }`}
                          >
                            {t(step.title)}
                          </div>
                          <div className="text-xs text-muted-foreground">{t(step.description)}</div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <Separator className="my-6" />

            {/* Inline field picker — shown when Add Fields step is active (mobile only) */}
            {currentStep === 'addFields' && (
              <div className="space-y-4 px-4 md:hidden">
                <div>
                  <h3 className="mb-2 text-sm font-semibold text-foreground">
                    <Trans>Selected Recipient</Trans>
                  </h3>
                  <EnvelopeRecipientSelector
                    selectedRecipient={editorFields.selectedRecipient}
                    onSelectedRecipientChange={(recipient) =>
                      editorFields.setSelectedRecipient(recipient.id)
                    }
                    recipients={envelope.recipients}
                    fields={envelope.fields}
                    className="w-full"
                    align="end"
                  />
                </div>

                <div>
                  <h3 className="mb-2 text-sm font-semibold text-foreground">
                    <Trans>Add Fields</Trans>
                  </h3>
                  <EnvelopeEditorFieldDragDrop
                    selectedRecipientId={editorFields.selectedRecipient?.id ?? null}
                    selectedEnvelopeItemId={currentEnvelopeItem?.id ?? null}
                    onFieldSelected={() => setIsMobileSidebarOpen(false)}
                  />
                </div>

                <Separator />
              </div>
            )}

            {/* Quick Actions. */}
            <div className="space-y-3 px-4">
              <h4 className="text-sm font-semibold text-foreground">
                <Trans>Quick Actions</Trans>
              </h4>
              <EnvelopeEditorSettingsDialog
                trigger={
                  <Button variant="ghost" size="sm" className="w-full justify-start">
                    <SettingsIcon className="mr-2 h-4 w-4" />
                    {isDocument ? (
                      <Trans>Document Settings</Trans>
                    ) : (
                      <Trans>Template Settings</Trans>
                    )}
                  </Button>
                }
              />

              {isDocument && (
                <EnvelopeDistributeDialog
                  documentRootPath={relativePath.documentRootPath}
                  trigger={
                    <Button
                      variant="ghost"
                      size="sm"
                      className="hidden w-full justify-start md:flex"
                    >
                      <SendIcon className="mr-2 h-4 w-4" />
                      <Trans>Send Document</Trans>
                    </Button>
                  }
                />
              )}

              {isDocument && (
                <EnvelopeRedistributeDialog
                  envelope={envelope}
                  trigger={
                    <Button
                      variant="ghost"
                      size="sm"
                      className="hidden w-full justify-start md:flex"
                    >
                      <SendIcon className="mr-2 h-4 w-4" />
                      <Trans>Resend Document</Trans>
                    </Button>
                  }
                />
              )}

              {/* <Button variant="ghost" size="sm" className="w-full justify-start">
              <FileText className="mr-2 h-4 w-4" />
              Save as Template
            </Button> */}

              {isTemplate && (
                <TemplateDirectLinkDialog
                  templateId={mapSecondaryIdToTemplateId(envelope.secondaryId)}
                  directLink={envelope.directLink}
                  recipients={envelope.recipients}
                  onCreateSuccess={async () => await syncEnvelope()}
                  onDeleteSuccess={async () => await syncEnvelope()}
                  trigger={
                    <Button variant="ghost" size="sm" className="w-full justify-start">
                      <LinkIcon className="mr-2 h-4 w-4" />
                      <Trans>Direct Link</Trans>
                    </Button>
                  }
                />
              )}

              <EnvelopeDuplicateDialog
                envelopeId={envelope.id}
                envelopeType={envelope.type}
                trigger={
                  <Button variant="ghost" size="sm" className="w-full justify-start">
                    <CopyPlusIcon className="mr-2 h-4 w-4" />
                    {isDocument ? (
                      <Trans>Duplicate Document</Trans>
                    ) : (
                      <Trans>Duplicate Template</Trans>
                    )}
                  </Button>
                }
              />

              <EnvelopeDownloadDialog
                envelopeId={envelope.id}
                envelopeStatus={envelope.status}
                envelopeItems={envelope.envelopeItems}
                trigger={
                  <Button variant="ghost" size="sm" className="w-full justify-start">
                    <DownloadCloudIcon className="mr-2 h-4 w-4" />
                    <Trans>Download PDF</Trans>
                  </Button>
                }
              />

              <Button
                variant="ghost"
                size="sm"
                className="w-full justify-start"
                onClick={() => setDeleteDialogOpen(true)}
              >
                <Trash2Icon className="mr-2 h-4 w-4" />
                {isDocument ? <Trans>Delete Document</Trans> : <Trans>Delete Template</Trans>}
              </Button>
            </div>

            {isDocument ? (
              <DocumentDeleteDialog
                id={mapSecondaryIdToDocumentId(envelope.secondaryId)}
                status={envelope.status}
                documentTitle={envelope.title}
                canManageDocument={true}
                open={isDeleteDialogOpen}
                onOpenChange={setDeleteDialogOpen}
                onDelete={async () => {
                  await navigate(relativePath.documentRootPath);
                }}
              />
            ) : (
              <TemplateDeleteDialog
                id={mapSecondaryIdToTemplateId(envelope.secondaryId)}
                open={isDeleteDialogOpen}
                onOpenChange={setDeleteDialogOpen}
                onDelete={async () => {
                  await navigate(relativePath.templateRootPath);
                }}
              />
            )}

            {/* Mobile-only sidebar bottom actions */}
            <div className="mt-auto space-y-2 px-4 pb-2 md:hidden">
              <Separator className="mb-3" />
              <DocumentAttachmentsPopover envelopeId={envelope.id} buttonSize="sm" />
              {isDocument && (
                <>
                  <EnvelopeDistributeDialog
                    documentRootPath={relativePath.documentRootPath}
                    trigger={
                      <Button size="sm" className="w-full">
                        <SendIcon className="mr-2 h-4 w-4" />
                        <Trans>Send Document</Trans>
                      </Button>
                    }
                  />
                  <EnvelopeRedistributeDialog
                    envelope={envelope}
                    trigger={
                      <Button size="sm" className="w-full">
                        <SendIcon className="mr-2 h-4 w-4" />
                        <Trans>Resend Document</Trans>
                      </Button>
                    }
                  />
                </>
              )}
            </div>

            {/* Footer of left sidebar. */}
            <div className="px-4 pb-4 md:mt-auto">
              <Button variant="ghost" className="w-full justify-start" asChild>
                <Link to={relativePath.basePath}>
                  <ArrowLeftIcon className="mr-2 h-4 w-4" />
                  {isDocument ? (
                    <Trans>Return to documents</Trans>
                  ) : (
                    <Trans>Return to templates</Trans>
                  )}
                </Link>
              </Button>
            </div>
          </div>

          {/* Main Content - Changes based on current step */}
          <AnimateGenericFadeInOut className="flex-1 overflow-y-auto" key={currentStep}>
            {match({ currentStep, isStepLoading })
              .with({ isStepLoading: true }, () => <SpinnerBox className="py-32" />)
              .with({ currentStep: 'upload' }, () => <EnvelopeEditorUploadPage />)
              .with({ currentStep: 'addFields' }, () => <EnvelopeEditorFieldsPage />)
              .with({ currentStep: 'preview' }, () => <EnvelopeEditorPreviewPage />)
              .exhaustive()}
          </AnimateGenericFadeInOut>
        </div>
      </div>
    </MobileSidebarContext.Provider>
  );
}
