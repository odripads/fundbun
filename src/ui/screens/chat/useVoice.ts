import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'

let readAloud = false
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setReadAloudPreference(enabled: boolean): void {
  if (readAloud === enabled) return
  readAloud = enabled
  listeners.forEach((listener) => listener())
}

export function useReadAloudPreference(): [boolean, (enabled: boolean) => void] {
  return [useSyncExternalStore(subscribe, () => readAloud, () => false), setReadAloudPreference]
}

export function speechSynthesisSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window
}

export function useReadAloud(enabled: boolean, messageId: string | null, text: string, fresh: boolean): { speaking: boolean; stop: () => void } {
  const [speaking, setSpeaking] = useState(false)
  const stop = useCallback(() => {
    if (speechSynthesisSupported()) window.speechSynthesis.cancel()
    setSpeaking(false)
  }, [])

  useEffect(() => {
    if (!enabled || !fresh || !messageId || !text.trim() || !speechSynthesisSupported()) return
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = /\p{Script=Han}/u.test(text) ? 'zh-CN' : /\b(?:aku|kamu|yang|berapa|tagihan|pengeluaran)\b/i.test(text) ? 'id-ID' : 'en-US'
    utterance.onend = () => setSpeaking(false)
    utterance.onerror = () => setSpeaking(false)
    window.speechSynthesis.cancel()
    setSpeaking(true)
    window.speechSynthesis.speak(utterance)
    return () => {
      utterance.onend = null
      utterance.onerror = null
    }
  }, [enabled, fresh, messageId, text])

  useEffect(() => {
    if (!enabled) stop()
  }, [enabled, stop])

  useEffect(() => () => {
    if (speechSynthesisSupported()) window.speechSynthesis.cancel()
  }, [])

  return { speaking: enabled && speaking, stop }
}
