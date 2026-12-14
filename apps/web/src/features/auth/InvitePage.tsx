import { writeClipboard } from '@/lib/clipboard'
import { useEffect, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from '@tanstack/react-router'
import { Check, Copy, Download, ExternalLink } from 'lucide-react'
import QRCode from 'qrcode'
import { Logo } from '@/components/app/brand'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldSeparator } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { api, meQuery, unwrap } from '@/lib/api'
import { downloadBlob } from '@/lib/download'
import { AuthLayout, authInput, authSlot, CodeInput, ErrorAlert } from './LoginPage'

const title = 'text-[1.75rem] leading-[1.1] font-semibold tracking-[-0.03em] text-balance'

export function InvitePage() {
  const { token } = useParams({ from: '/invite/$token' })
  const invite = useQuery({
    queryKey: ['invite', token],
    queryFn: () => unwrap(api.api.auth.invites[':token'].$get({ param: { token } })),
    retry: false,
    staleTime: Infinity,
  })
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null)

  return (
    <AuthLayout>
      <div className="mb-4 flex justify-center"><Logo size={48} /></div>
      {invite.isPending && <p className="flex items-center justify-center gap-2 text-sm text-muted-foreground"><Spinner />Checking your invite…</p>}
      {invite.isError && (
        <div className="flex flex-col gap-4 text-center">
          <h1 className={title}>This invite can't be used</h1>
          <ErrorAlert error={invite.error} />
        </div>
      )}
      {invite.data && !backupCodes && <AcceptForm token={token} invite={invite.data} onDone={setBackupCodes} />}
      {backupCodes && <BackupCodes codes={backupCodes} space={invite.data?.spaceName ?? 'DevDash'} />}
    </AuthLayout>
  )
}

type Invite = { email: string; username: string; role: string; spaceName: string; totpSecret: string; totpUri: string }

function AcceptForm({ token, invite, onDone }: { token: string; invite: Invite; onDone: (codes: string[]) => void }) {
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')

  const accept = useMutation({
    mutationFn: () => unwrap(api.api.auth.invites[':token'].$post({ param: { token }, json: { name, password, code } })),
    onSuccess: (r) => {
      qc.setQueryData(meQuery.queryKey, r.user)
      onDone(r.backupCodes)
    },
    onError: () => setCode(''),
  })
  const ready = name.trim() && password && code.length === 6
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (ready && !accept.isPending) accept.mutate()
  }

  return (
    <>
      {/* The space you're joining is the one big thing. */}
      <div className="mb-8 flex flex-col gap-1 text-center">
        <h1 className={title}>Join {invite.spaceName}</h1>
        <p className="text-sm text-pretty text-muted-foreground">
          You'll sign in as <span className="font-medium text-foreground">{invite.username}</span> or {invite.email}
          {invite.role === 'admin' && <Badge variant="secondary" className="ml-1.5 align-middle">Admin</Badge>}
        </p>
      </div>
      <form onSubmit={submit} className="rounded-2xl bg-surface p-5 md:p-6">
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="name">Your name</FieldLabel>
            <Input id="name" autoComplete="name" required className={authInput} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field>
            <FieldLabel htmlFor="password">Password</FieldLabel>
            <input type="hidden" autoComplete="username" value={invite.email} readOnly />
            <Input id="password" type="password" autoComplete="new-password" required className={authInput} value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <FieldSeparator className="*:data-[slot=field-separator-content]:bg-surface">Two-step sign-in</FieldSeparator>
          <AuthenticatorSetup secret={invite.totpSecret} uri={invite.totpUri} />
          <Field>
            <FieldLabel htmlFor="otp">Code from the app</FieldLabel>
            <CodeInput id="otp" value={code} onChange={setCode} slotClassName={authSlot} />
          </Field>
          <ErrorAlert error={accept.error} />
          <Button type="submit" size="lg" className="h-10 w-full" disabled={!ready || accept.isPending}>
            {accept.isPending && <Spinner />}Create account
          </Button>
        </FieldGroup>
      </form>
    </>
  )
}

/** Adding this space to an authenticator app: a QR code (a link on phones) and the key to type. */
function AuthenticatorSetup({ secret, uri }: { secret: string; uri: string }) {
  const [qr, setQr] = useState('')
  const [copied, setCopied] = useState(false)
  useEffect(() => { QRCode.toDataURL(uri, { margin: 1, width: 320 }).then(setQr) }, [uri])
  return (
    <Field>
      <FieldDescription>Add this space to an authenticator app (Google Authenticator, 1Password, Aegis…), then enter the 6-digit code it shows.</FieldDescription>
      <Button asChild variant="outline" className="h-10 bg-background hover:bg-background/70 md:hidden">
        <a href={uri}><ExternalLink />Add to authenticator app</a>
      </Button>
      {qr && <img src={qr} alt="QR code for your authenticator app" className="mx-auto hidden size-40 rounded-xl bg-white p-1.5 md:block" />}
      <div className="flex items-center gap-2 rounded-xl bg-background py-1.5 pr-1.5 pl-3">
        <code className="flex-1 font-mono text-xs break-words text-muted-foreground">{secret.match(/.{1,4}/g)!.join(' ')}</code>
        <Button type="button" size="sm" variant="ghost" onClick={() => writeClipboard(secret).then(() => setCopied(true))}>
          {copied ? <Check /> : <Copy />}{copied ? 'Copied' : 'Copy key'}
        </Button>
      </div>
    </Field>
  )
}

/** An admin's sign-in reset link: a new password, and the authenticator they have (or a new one, when the admin reset it). */
export function ResetPage() {
  const { token } = useParams({ from: '/reset/$token' })
  const qc = useQueryClient()
  const navigate = useNavigate()
  const reset = useQuery({
    queryKey: ['reset', token],
    queryFn: () => unwrap(api.api.auth.resets[':token'].$get({ param: { token } })),
    retry: false,
    staleTime: Infinity,
  })
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null)
  const save = useMutation({
    mutationFn: () => unwrap(api.api.auth.resets[':token'].$post({ param: { token }, json: { password, code } })),
    onSuccess: (r) => {
      qc.setQueryData(meQuery.queryKey, r.user)
      if (r.backupCodes) setBackupCodes(r.backupCodes)
      else navigate({ to: '/' })
    },
    onError: () => setCode(''),
  })
  const r = reset.data
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (password && code.length === 6 && !save.isPending) save.mutate()
  }

  return (
    <AuthLayout>
      <div className="mb-4 flex justify-center"><Logo size={48} /></div>
      {reset.isPending && <p className="flex items-center justify-center gap-2 text-sm text-muted-foreground"><Spinner />Checking your link…</p>}
      {reset.isError && (
        <div className="flex flex-col gap-4 text-center">
          <h1 className={title}>This link can't be used</h1>
          <ErrorAlert error={reset.error} />
        </div>
      )}
      {r && !backupCodes && (
        <>
          <div className="mb-8 flex flex-col gap-1 text-center">
            <h1 className={title}>Reset your sign-in</h1>
            <p className="text-sm text-pretty text-muted-foreground">
              For <span className="font-medium text-foreground">{r.username}</span> in {r.spaceName}. You'll be signed out everywhere else.
            </p>
          </div>
          <form onSubmit={submit} className="rounded-2xl bg-surface p-5 md:p-6">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="password">New password</FieldLabel>
                <input type="hidden" autoComplete="username" value={r.email} readOnly />
                <Input id="password" type="password" autoComplete="new-password" required className={authInput} value={password} onChange={(e) => setPassword(e.target.value)} />
              </Field>
              {r.totpSecret && r.totpUri && <>
                <FieldSeparator className="*:data-[slot=field-separator-content]:bg-surface">New two-step sign-in</FieldSeparator>
                <AuthenticatorSetup secret={r.totpSecret} uri={r.totpUri} />
              </>}
              <Field>
                <FieldLabel htmlFor="otp">{r.resetTotp ? 'Code from the app' : 'Code from your authenticator'}</FieldLabel>
                <CodeInput id="otp" value={code} onChange={setCode} slotClassName={authSlot} />
                {!r.resetTotp && <FieldDescription>The one you sign in with now. Lost it? Ask the admin for a link that also resets two-step sign-in.</FieldDescription>}
              </Field>
              <ErrorAlert error={save.error} />
              <Button type="submit" size="lg" className="h-10 w-full" disabled={!password || code.length !== 6 || save.isPending}>
                {save.isPending && <Spinner />}Save and sign in
              </Button>
            </FieldGroup>
          </form>
        </>
      )}
      {backupCodes && <BackupCodes codes={backupCodes} space={r?.spaceName ?? 'DevDash'} />}
    </AuthLayout>
  )
}

function BackupCodes({ codes, space }: { codes: string[]; space: string }) {
  const navigate = useNavigate()
  const [saved, setSaved] = useState(false)
  const text = `${space} backup codes. Each code works once.\n\n${codes.join('\n')}\n`
  const download = () => {
    downloadBlob(new Blob([text], { type: 'text/plain' }), `${space.toLowerCase().replace(/\W+/g, '-')}-backup-codes.txt`)
    setSaved(true)
  }
  return (
    <>
      <div className="mb-8 flex flex-col gap-1 text-center">
        <h1 className={title}>Save your backup codes</h1>
        <p className="text-sm text-pretty text-muted-foreground">If you lose your phone, each code signs you in once. You won't see them again.</p>
      </div>
      <div className="rounded-2xl bg-surface p-5 md:p-6">
        <ul className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-xl bg-background px-4 py-3 font-mono text-sm tabular-nums" data-selectable>
          {codes.map((c) => <li key={c} className="py-0.5">{c}</li>)}
        </ul>
        <div className="mt-4 grid grid-cols-2 gap-2">
          <Button variant="outline" className="h-10 bg-background hover:bg-background/70" onClick={download}><Download />Download</Button>
          <Button variant="outline" className="h-10 bg-background hover:bg-background/70" onClick={() => writeClipboard(text).then(() => setSaved(true))}><Copy />Copy</Button>
        </div>
        <Button size="lg" className="mt-3 h-10 w-full" disabled={!saved} onClick={() => navigate({ to: '/' })}>
          {saved ? 'Continue to DevDash' : 'Download or copy the codes first'}
        </Button>
      </div>
    </>
  )
}
