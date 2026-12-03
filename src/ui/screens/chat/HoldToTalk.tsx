import { Mic } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import styles from './Composer.module.css'

interface RecognitionEvent {
  resultIndex: number
  results: {
    [index: number]: { 0: { transcript: string }; isFinal: boolean }
  }
}

interface OnDeviceRecognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  onDevice: boolean
  onresult: ((event: RecognitionEvent) => void) | null
  onerror: (() => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
}

interface RecognitionConstructor {
  new(): OnDeviceRecognition
  available?(options: { langs: string[]; onDevice: true }): Promise<boolean>
}

function constructorOf(): RecognitionConstructor | null {
  const root = globalThis as { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor }
  return root.SpeechRecognition ?? root.webkitSpeechRecognition ?? null
}

export async function onDeviceSpeechAvailable(): Promise<boolean> {
  const Constructor = constructorOf()
  if (!Constructor?.available) return false
  try {
    return await Constructor.available({ langs: ['en-US', 'zh-CN', 'id-ID'], onDevice: true })
  } catch {
    return false
  }
}

export function HoldToTalk({ onSend, busy }: { onSend: (text: string) => void; busy: boolean }) {
  const [available, setAvailable] = useState(false)
  const [listening, setListening] = useState(false)
  const [error, setError] = useState(false)
  const recognition = useRef<OnDeviceRecognition | null>(null)
  const transcript = useRef('')
  const send = useRef(onSend)
  send.current = onSend

  useEffect(() => {
    let current = true
    void onDeviceSpeechAvailable().then((yes) => {
      if (current) setAvailable(yes)
    })
    return () => {
      current = false
      recognition.current?.stop()
    }
  }, [])

  if (!available) return null

  const start = () => {
    if (busy || listening) return
    const Constructor = constructorOf()
    if (!Constructor) return
    setError(false)
    transcript.current = ''
    const next = new Constructor()
    next.lang = navigator.language || 'en-US'
    next.continuous = false
    next.interimResults = true
    next.onDevice = true
    next.onresult = (event) => {
      const result = event.results[event.resultIndex]
      if (result?.isFinal) transcript.current = `${transcript.current} ${result[0].transcript}`.trim()
    }
    next.onerror = () => {
      transcript.current = ''
      setError(true)
      setListening(false)
    }
    next.onend = () => {
      setListening(false)
      recognition.current = null
      const text = transcript.current.trim()
      transcript.current = ''
      if (text) send.current(text)
    }
    recognition.current = next
    try {
      next.start()
      setListening(true)
    } catch {
      recognition.current = null
      setError(true)
    }
  }

  const stop = () => {
    if (!listening) return
    setListening(false)
    recognition.current?.stop()
  }

  const pointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    event.preventDefault()
    start()
  }

  const keyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ' || event.repeat) return
    event.preventDefault()
    start()
  }

  const keyUp = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ') return
    event.preventDefault()
    stop()
  }

  return (
    <>
      <button
        type="button"
        className={styles.mic}
        aria-label={listening ? 'Release to send' : 'Hold to talk'}
        aria-pressed={listening}
        title="On-device speech recognition · hold the mic or Space, release to send"
        disabled={busy}
        onPointerDown={pointerDown}
        onPointerUp={stop}
        onPointerCancel={stop}
        onKeyDown={keyDown}
        onKeyUp={keyUp}
      >
        <Mic aria-hidden="true" />
      </button>
      {error ? <span className={styles.voiceError} role="alert">On-device speech recognition could not start.</span> : null}
    </>
  )
}
