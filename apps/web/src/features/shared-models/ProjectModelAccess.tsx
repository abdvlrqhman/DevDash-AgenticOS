import { useState } from 'react'
import { Share2 } from 'lucide-react'
import { Section } from '@/components/app/page'
import { Button } from '@/components/ui/button'
import { meQuery } from '@/lib/api'
import { useQuery } from '@tanstack/react-query'
import { ModelGrants, ShareModelDialog } from './SharedModelsPage'
import { ProjectModelSummary } from './ModelSummary'
import type { ProjectModels } from './data'

export function ProjectModelAccess({ slug, name, models }: { slug: string; name: string; models: ProjectModels }) {
  const me = useQuery(meQuery).data
  const [sharing, setSharing] = useState(false)
  return (
    <>
      {me?.role === 'admin' && (
        <Section title="Project model access" description="Share models for sessions in this project."
          action={<Button size="sm" variant="outline" disabled={models.archived || !models.recipients.length} onClick={() => setSharing(true)}>
            <Share2 />Share a model
          </Button>}>
          {!!models.sent.length && <ModelGrants grants={models.sent} />}
          {!models.archived && !models.recipients.length && !models.sent.length && (
            <p className="text-sm text-muted-foreground">Add a project member to share a model here.</p>
          )}
        </Section>
      )}
      {!!models.received.length && (
        <Section title={models.received.length === 1 ? 'Your project model' : 'Your project models'}>
          <ul className="grid gap-2 sm:grid-cols-2">
            {models.received.map((model) => <li key={model.id}><ProjectModelSummary model={model} /></li>)}
          </ul>
        </Section>
      )}
      {sharing && me && (
        <ShareModelDialog adminId={me.id} close={() => setSharing(false)} project={{ slug, name, recipients: models.recipients }} />
      )}
    </>
  )
}
