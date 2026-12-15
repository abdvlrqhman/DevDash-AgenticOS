import { useEffect, useState } from 'react'

/** The time now, ticking every `ms` while `on` (a running timer on screen); still otherwise. */
export function useNow(on: boolean, ms = 1000) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [on, ms])
  return now
}
