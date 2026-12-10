import { useState, type FormEvent } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpRight, MessageSquare, Pencil, Plus, Share2, X } from 'lucide-react'
import { confirmAction } from '@/components/app/confirm'
import { NativeSelect } from '@/components/app/native-select'
import { PageBody, PageHeader, Section } from '@/components/app/page'
import { ResponsiveDialog } from '@/components/app/responsive-dialog'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { api, meQuery, unwrap } from '@/lib/api'
import { toast } from '@/lib/toast'
import { ErrorAlert } from '../auth/LoginPage'
import { ModelField, ThinkingLevelField } from '../claude/ModelChoices'
import { profilesQuery, relativeTime } from '../claude/data'
import { modelsApi, sharedModelsQuery, type ProjectModels, type SentModel, type SharedChat } from './data'
import { SharedFromAdmin, thinkingLabel } from './ModelSummary'

export function SharedModelsPage() {
  const me = useQuery(meQuery).data!
  const qc = useQueryClient()
  const { data, error, isPending } = useQuery(sharedModelsQuery)
  const [sharing, setSharing] = useState(false)
  const navigate = useNavigate()
  const start = useMutation({
    mutationFn: (id: string) => unwrap(modelsApi.chats.$post({ json: { shareId: id } })),
    onSuccess: ({ id }) => {
      void qc.invalidateQueries(sharedModelsQuery)
      void navigate({ to: '/sessions/shared-models/$id', params: { id } })
    },
    onError: () => void qc.invalidateQueries(sharedModelsQuery),
  })
  return (
    <>
      <PageHeader title="Shared models" back="/sessions" actions={me.role === 'admin' && (
        <Button size="sm" onClick={() => setSharing(true)}><Plus />Share a model</Button>
      )} />
      <PageBody className="gap-8">
        <ErrorAlert error={error || start.error} />
        {isPending && <Skeleton className="h-36 max-w-md rounded-2xl" />}
        {!!data?.received.length && (
          <Section title="Available to you">
            <ul className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,17rem),1fr))]">
              {data.received.map((model) => (
                <li key={model.id} className="flex min-w-0 flex-col items-start gap-4 rounded-2xl border bg-surface p-4">
                  <SharedFromAdmin name={model.adminName} />
                  <div className="w-full min-w-0">
                    <h3 className="text-lg font-semibold [overflow-wrap:anywhere]">{model.name}</h3>
                    <p className="mt-1 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{model.model}</p>
                  </div>
                  <dl className="grid w-full grid-cols-2 gap-3 border-t pt-3 text-sm">
                    <div className="min-w-0"><dt className="text-xs text-muted-foreground">Provider</dt><dd className="mt-1 break-words font-medium">{model.provider}</dd></div>
                    <div className="min-w-0"><dt className="text-xs text-muted-foreground">Thinking level</dt><dd className="mt-1 break-words font-medium">{thinkingLabel(model.effort)}</dd></div>
                  </dl>
                  <Button size="sm" className="mt-auto" disabled={start.isPending} onClick={() => start.mutate(model.id)}>
                    {start.isPending && start.variables === model.id ? <Spinner /> : <MessageSquare />}Start chat
                  </Button>
                </li>
              ))}
            </ul>
          </Section>
        )}
        {me.role === 'admin' && data && (
          <Section title="Shared by you">
            {!data.sent.length ? (
              <p className="rounded-2xl bg-surface p-4 text-sm text-muted-foreground">Share a model from T3 Code so a teammate can start a private text chat.</p>
            ) : <ModelGrants grants={data.sent} />}
          </Section>
        )}
        {!!data?.chats.length && (
          <Section title="Your private chats">
            <SharedChats chats={data.chats} />
          </Section>
        )}
        {me.role !== 'admin' && data && !data.received.length && (
          <p className="rounded-2xl bg-surface p-4 text-sm text-muted-foreground">Models shared with you by an admin will appear here.</p>
        )}
      </PageBody>
      {sharing && <ShareModelDialog close={() => setSharing(false)} />}
    </>
  )
}

export function ModelGrants({ grants }: { grants: SentModel[] }) {
  const qc = useQueryClient()
  const [editing, setEditing] = useState<SentModel>()
  const revoke = useMutation({
    mutationFn: (id: string) => unwrap(modelsApi.grants[':id'].$delete({ param: { id } })),
    onSuccess: () => {
      void qc.invalidateQueries(sharedModelsQuery)
      toast.success('Model access revoked')
    },
  })
  const revokeShare = async (share: SentModel) => {
    if (await confirmAction({
      title: 'Revoke model access?',
      description: `${share.recipientName} can still read their past chats with ${share.name}. New messages will be disabled.`,
      action: 'Revoke access', destructive: true,
    })) revoke.mutate(share.id)
  }
  return (
    <>
      <ul className="divide-y rounded-2xl bg-surface px-4">
        {grants.map((model) => (
          <li key={model.id} className="flex items-center gap-3 py-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{model.name} <span className="font-normal text-muted-foreground">· {model.recipientName}</span></p>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">{model.provider} · {thinkingLabel(model.effort)} thinking · {model.model}{!model.available && ' · Paused'}</p>
            </div>
            <div className="flex shrink-0 gap-1">
              <Button size="icon-sm" variant="ghost" title="Edit shared model" aria-label={`Edit ${model.name} for ${model.recipientName} (${thinkingLabel(model.effort)} thinking)`}
                disabled={!model.available || revoke.isPending} onClick={() => setEditing(model)}><Pencil /></Button>
              <Button size="icon-sm" variant="ghost" title="Revoke access" aria-label={`Revoke ${model.name} for ${model.recipientName} (${thinkingLabel(model.effort)} thinking)`}
                disabled={revoke.isPending} onClick={() => void revokeShare(model)}><X /></Button>
            </div>
          </li>
        ))}
      </ul>
      <ErrorAlert error={revoke.error} />
      {editing && <ShareModelDialog editing={editing} close={() => setEditing(undefined)} />}
    </>
  )
}

export function SharedChats({ chats }: { chats: SharedChat[] }) {
  return (
    <ul className="divide-y rounded-2xl bg-surface p-1">
      {chats.map((chat) => (
        <li key={chat.id}>
          <Link to="/sessions/shared-models/$id" params={{ id: chat.id }} className="flex items-center gap-3 rounded-xl px-3 py-3 text-sm hover:bg-surface-2">
            <MessageSquare className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{chat.title}</span>
              <span className="block truncate text-xs text-muted-foreground">{chat.share.name}{!chat.share.available && ' · Model unavailable'}</span>
            </span>
            <span className="shrink-0 text-xs text-muted-foreground">{relativeTime(chat.updatedAt)}</span>
            <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" />
          </Link>
        </li>
      ))}
    </ul>
  )
}

export function ShareModelDialog({ close, project, editing }: {
  close: () => void
  project?: { slug: string; name: string; recipients: ProjectModels['recipients'] }
  editing?: SentModel
}) {
  const qc = useQueryClient()
  const adminId = useQuery(meQuery).data?.id
  const [recipient, setRecipient] = useState('')
  const [name, setName] = useState(editing?.name ?? '')
  const [model, setModel] = useState(editing?.model ?? '')
  const [effort, setEffort] = useState<string | null>(editing?.effort ?? null)
  const [custom, setCustom] = useState(false)
  const [lookup, setLookup] = useState(editing?.model ?? '')
  const id = model.trim()
  const members = useQuery({ queryKey: ['members'], queryFn: () => unwrap(api.api.members.$get()), enabled: !project && !editing })
  const catalog = useQuery({
    queryKey: ['shared-models', 'catalog', lookup],
    queryFn: () => unwrap(modelsApi.catalog.$get({ query: { model: lookup || undefined } })),
    staleTime: 60_000,
  })
  const profiles = useQuery(profilesQuery)
  const myDefault = profiles.data?.defaults
  const models = catalog.data?.models ?? []
  const selected = models.find((entry) => entry.value === id)
  const provider = selected?.group ?? (editing?.model === id ? editing.provider : undefined)
  const defaultModel = myDefault?.harness === 't3code' ? models.find((entry) => entry.value === myDefault.model) : undefined
  const recipients = project?.recipients ?? members.data?.users.filter((user) => user.id !== adminId) ?? []
  const selectionChanged = !editing || id !== editing.model || effort !== editing.effort
  const nameChanged = !!editing && name.trim() !== editing.name
  const save = useMutation({
    mutationFn: () => {
      if (editing) {
        return unwrap(modelsApi.grants[':id'].$patch({ param: { id: editing.id }, json: {
          ...(selectionChanged && { model: id, effort }),
          ...(nameChanged && { name: name.trim() }),
        } }))
      }
      return unwrap(modelsApi.grants.$post({ json: {
        recipientId: Number(recipient), model: id, effort, name: name.trim(), project: project?.slug,
      } }))
    },
    onSuccess: () => {
      void qc.invalidateQueries(sharedModelsQuery)
      toast.success(editing ? 'Shared model updated' : 'Model shared')
      close()
    },
  })
  const canSave = !save.isPending && (!!selected || !selectionChanged) && (editing ? selectionChanged || nameChanged : !!recipient)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (canSave) save.mutate()
  }

  return (
    <ResponsiveDialog open onOpenChange={(value) => !value && close()}
      title={editing ? 'Edit shared model' : project ? `Share a model in ${project.name}` : 'Share a model'}
      description={editing ? `Future messages in ${editing.recipientName}’s shared chats use these settings.`
        : project ? 'This member can use the model in private text sessions started in this project.'
        : 'Choose one of your T3 Code models and who can use it in a private text chat.'}>
      <form onSubmit={submit}>
        <FieldGroup className="gap-4">
          {!editing && <Field>
            <FieldLabel htmlFor="share-recipient">Share with</FieldLabel>
            <NativeSelect id="share-recipient" value={recipient} onChange={(e) => setRecipient(e.target.value)} required>
              <option value="">{!project && members.isPending ? 'Loading members…' : project ? 'Choose a project member' : 'Choose a team member'}</option>
              {recipients.map((user) => <option key={user.id} value={user.id}>{user.name} (@{user.username})</option>)}
            </NativeSelect>
          </Field>}
          <Field>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor="share-model">Model</FieldLabel>
              {defaultModel && id !== defaultModel.value && (
                <Button type="button" size="xs" variant="ghost" onClick={() => {
                  setCustom(false)
                  setModel(defaultModel.value)
                  setEffort(myDefault?.effort && defaultModel.supportedEffortLevels.includes(myDefault.effort) ? myDefault.effort : null)
                }}>Use my default</Button>
              )}
            </div>
            {catalog.isPending && !custom && !editing ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner />Loading your connected models…</p>
            ) : (
              <ModelField id="share-model" harness="t3code" models={models} value={model} custom={custom} onCustom={setCustom} hideDefault
                onChange={(value) => { setModel(value); if (value !== model) setEffort(null) }} note={selected?.group ?? ''} />
            )}
            {provider && <FieldDescription>Provider · {provider}</FieldDescription>}
            {custom && !selected && (
              <Button type="button" variant="outline" size="sm" className="self-start" disabled={!/^[^/\s]+\/.+/.test(id) || id.length > 160 || catalog.isFetching}
                onClick={() => { if (lookup === id) void catalog.refetch(); else setLookup(id) }}>
                {catalog.isFetching && <Spinner />}Find model
              </Button>
            )}
            {custom && lookup === id && catalog.isSuccess && !selected && <FieldDescription>This model is unavailable for sharing.</FieldDescription>}
            {catalog.isSuccess && !models.length && (
              <FieldDescription>Connect a provider in <Link to="/sessions/setup" className="underline" onClick={close}>Agent setup</Link> to share a model.</FieldDescription>
            )}
          </Field>
          <ThinkingLevelField id="share-effort" levels={selected?.supportedEffortLevels ?? []} value={effort} onChange={setEffort} />
          <Field>
            <FieldLabel htmlFor="share-name">Display name <span className="font-normal text-muted-foreground">(optional)</span></FieldLabel>
            <Input id="share-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={selected?.displayName || 'Use the model name'} maxLength={80} />
          </Field>
          <ErrorAlert error={members.error || catalog.error || save.error} />
          <Button type="submit" className="h-9" disabled={!canSave}>
            {save.isPending ? <Spinner /> : editing ? <Pencil /> : <Share2 />}{editing ? 'Save changes' : 'Share model'}
          </Button>
        </FieldGroup>
      </form>
    </ResponsiveDialog>
  )
}
