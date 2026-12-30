import { useRef, useEffect, useState, useCallback } from 'react'
import Box from '@mui/material/Box'
import Drawer from '@mui/material/Drawer'
import Typography from '@mui/material/Typography'
import TextField from '@mui/material/TextField'
import IconButton from '@mui/material/IconButton'
import Button from '@mui/material/Button'
import CircularProgress from '@mui/material/CircularProgress'
import Tooltip from '@mui/material/Tooltip'
import Accordion from '@mui/material/Accordion'
import AccordionSummary from '@mui/material/AccordionSummary'
import AccordionDetails from '@mui/material/AccordionDetails'
import Chip from '@mui/material/Chip'
import CloseIcon from '@mui/icons-material/Close'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline'
import SmartToyIcon from '@mui/icons-material/SmartToy'
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline'
import ExpandMoreIcon from '@mui/icons-material/ExpandMore'
import CancelIcon from '@mui/icons-material/Cancel'
import { tokens } from '../../styles/tokens'
import { chatHistory, newId, useAiChatStore } from '../../store/aiChatStore'
import { useAppStore } from '../../store/appStore'
import { ThumbsRow } from './ThumbsRow'
import { ActionCard } from '../actions/ActionCard'
import type { ToolStep } from '../../store/aiChatStore'
import type { AiProviderSettings } from '../../../../preload/index'

const PANEL_WIDTH = 420

const WELCOME_MESSAGE =
  'I\'m the SQL Sentinel AI assistant.\n\nAsk me:\n• "Why is CPU usage high?"\n• "Which servers have issues?"\n• "Critical alerts in the last 24h?"\n• "Analyze blocking sessions"'

interface AIPanelProps {
  open: boolean
  onClose: () => void
}

export function AIPanel({ open, onClose }: AIPanelProps): React.JSX.Element {
  const {
    messages,
    loading,
    addMessage,
    setLoading,
    clear,
    streamingText,
    toolSteps,
    startStreaming,
    appendToken,
    addToolStep,
    completeToolStep,
    finalizeStreaming,
    resetStreaming,
    feedbackByMessageId,
    setFeedback,
    proposedActions,
    upsertProposedAction
  } = useAiChatStore()
  const [input, setInput] = useState('')
  // Health state: 'unknown' before the first probe, 'ok' / 'down' afterwards.
  // Drives the inline banner shown when the user opens the panel — saves them
  // from typing a question only to hit a 30-60s timeout.
  const [ollamaHealth, setOllamaHealth] = useState<'unknown' | 'ok' | 'down'>('unknown')
  const [providerSettings, setProviderSettings] = useState<AiProviderSettings | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  const unsubscribeRef = useRef<(() => void) | null>(null)
  // Token batching: accumulate tokens between animation frames so 30-80 tokens/sec
  // from the LLM collapse into at most ~60 store updates/sec (one per frame) instead
  // of one Zustand setState per token.
  const tokenBufRef = useRef('')
  const tokenRafRef = useRef<number | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      unsubscribeRef.current?.()
      unsubscribeRef.current = null
    }
  }, [])

  // Probe the configured provider every time the panel opens. We deliberately
  // re-probe on each open: the user may have just started Ollama or fixed a key.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setOllamaHealth('unknown')
    Promise.all([window.sqlSentinel.aiGetSettings(), window.sqlSentinel.aiCheck()])
      .then(([settings, health]) => {
        if (cancelled) return
        if (settings.ok) setProviderSettings(settings.data)
        const ok = health.ok && health.data === true
        setOllamaHealth(ok ? 'ok' : 'down')
      })
      .catch(() => {
        if (!cancelled) setOllamaHealth('down')
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const providerLabel = providerSettings
    ? providerSettings.provider === 'claude'
      ? `Claude · ${providerSettings.claudeModel}`
      : `Ollama · ${providerSettings.ollamaModel}`
    : 'AI provider'


  // Scroll to bottom when new messages arrive
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, loading])

  /** Stop listening to the current request and discard its unflushed text. */
  const dropRequest = useCallback(() => {
    unsubscribeRef.current?.()
    unsubscribeRef.current = null
    if (tokenRafRef.current) cancelAnimationFrame(tokenRafRef.current)
    tokenRafRef.current = null
    tokenBufRef.current = ''
  }, [])

  const handleClear = useCallback(() => {
    if (unsubscribeRef.current) void window.sqlSentinel.aiAgentCancel()
    dropRequest()
    clear()
  }, [clear, dropRequest])

  const sendMessage = useCallback(async () => {
    const text = input.trim()
    if (!text || loading) return

    setInput('')
    const targetServerId = useAppStore.getState().selectedServerId ?? undefined
    addMessage({ role: 'user', content: text, ts: Date.now(), targetServerId })
    setLoading(true)
    dropRequest()
    startStreaming()
    const requestId = newId()

    const history = chatHistory(useAiChatStore.getState().messages)

    const flushTokens = (): void => {
      tokenRafRef.current = null
      if (tokenBufRef.current) {
        appendToken(tokenBufRef.current)
        tokenBufRef.current = ''
      }
    }

    const unsubscribe = window.sqlSentinel.onAiStreamEvent((ev) => {
      // Late events of an earlier request must not end up in this answer
      if (!mountedRef.current || ev.requestId !== requestId) return
      if (ev.type === 'token') {
        tokenBufRef.current += ev.text
        if (!tokenRafRef.current) tokenRafRef.current = requestAnimationFrame(flushTokens)
      } else if (ev.type === 'tool_start') {
        addToolStep(ev.name)
      } else if (ev.type === 'tool_end') {
        completeToolStep(ev.name, ev.output)
      } else if (ev.type === 'action_proposed') {
        upsertProposedAction(ev.action)
      } else if (ev.type === 'done') {
        unsubscribeRef.current?.()
        unsubscribeRef.current = null
        if (tokenRafRef.current) { cancelAnimationFrame(tokenRafRef.current); tokenRafRef.current = null }
        flushTokens()
        finalizeStreaming()
        if (mountedRef.current) setLoading(false)
      } else if (ev.type === 'error') {
        unsubscribeRef.current?.()
        unsubscribeRef.current = null
        if (tokenRafRef.current) { cancelAnimationFrame(tokenRafRef.current); tokenRafRef.current = null }
        flushTokens()
        if (ev.message === 'Cancelled') {
          finalizeStreaming()
        } else {
          resetStreaming(ev.message)
        }
        if (mountedRef.current) setLoading(false)
      }
    })
    unsubscribeRef.current = unsubscribe

    try {
      const result = await window.sqlSentinel.aiAgentStream(text, history, {
        targetServerId,
        requestId
      })
      if (!result.ok) {
        unsubscribeRef.current?.()
        unsubscribeRef.current = null
        resetStreaming(result.error)
        if (mountedRef.current) setLoading(false)
      }
    } catch (err) {
      console.error('[AIPanel] aiAgentStream threw:', err)
      unsubscribeRef.current?.()
      unsubscribeRef.current = null
      resetStreaming(err instanceof Error ? err.message : String(err))
      if (mountedRef.current) setLoading(false)
    }
  }, [input, loading, addMessage, setLoading, dropRequest, startStreaming, appendToken, addToolStep, completeToolStep, finalizeStreaming, resetStreaming, upsertProposedAction])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        sendMessage()
      }
    },
    [sendMessage]
  )

  return (
    <Drawer
      anchor="right"
      open={open}
      onClose={onClose}
      variant="temporary"
      PaperProps={{ sx: { width: PANEL_WIDTH, display: 'flex', flexDirection: 'column' } }}
    >
      {/* Header */}
      <Box
        sx={{
          px: 2,
          pt: 1.5,
          pb: 0,
          display: 'flex',
          flexDirection: 'column',
          bgcolor: tokens.color.accent,
          color: '#fff',
          flexShrink: 0
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, pb: 1 }}>
          <SmartToyIcon sx={{ fontSize: 20 }} />
          <Box sx={{ flex: 1 }}>
            <Typography
              sx={{
                fontSize: tokens.font.sizeMd,
                fontWeight: tokens.font.weightBold,
                lineHeight: 1.2
              }}
            >
              AI DBA Assistant
            </Typography>
            <Typography sx={{ fontSize: tokens.font.sizeXs, opacity: 0.85 }}>
              {providerLabel}
            </Typography>
          </Box>
          <Tooltip title="Clear history">
            <IconButton
              size="small"
              onClick={handleClear}
              aria-label="Clear AI chat history"
              sx={{ color: 'rgba(255,255,255,0.8)' }}
            >
              <DeleteOutlineIcon fontSize="small" />
            </IconButton>
          </Tooltip>
          <Tooltip title="Close">
            <IconButton
              size="small"
              onClick={onClose}
              aria-label="Close AI assistant"
              sx={{ color: 'rgba(255,255,255,0.8)' }}
            >
              <CloseIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        </Box>
      </Box>

      <>
        {/* Health banner — shown only when Ollama is unreachable. Surfaces the
            problem proactively instead of waiting for the 30-60s stream timeout. */}
        {ollamaHealth === 'down' && (
          <Box
            role="alert"
            sx={{
              px: 2,
              py: 1,
              bgcolor: tokens.color.danger,
              color: '#fff',
              fontSize: tokens.font.sizeXs,
              borderBottom: '1px solid rgba(0,0,0,0.2)'
            }}
          >
            {providerSettings?.provider === 'claude'
              ? 'Claude is not reachable. Check the API key, model, and network access in Settings.'
              : (
                <>
                  Ollama is not reachable. Start it with{' '}
                  <Box component="code" sx={{ bgcolor: 'rgba(0,0,0,0.25)', px: 0.5, borderRadius: 0.5 }}>
                    ollama serve
                  </Box>{' '}
                  and ensure the model is available.
                </>
              )}
          </Box>
        )}

        {/* Messages area */}
        <Box
          sx={{
            flex: 1,
            overflowY: 'auto',
            px: 2,
            py: 1.5,
            display: 'flex',
            flexDirection: 'column',
            gap: 1.5,
            bgcolor: tokens.color.bgBase
          }}
        >
          {/* Welcome bubble */}
          <MessageBubble role="assistant" content={WELCOME_MESSAGE} />

          {messages.map((msg, i) => {
            const isAssistant = msg.role === 'assistant'
            // Walk back to find the user question this assistant message answers.
            const priorUser = isAssistant
              ? [...messages.slice(0, i)].reverse().find((m) => m.role === 'user')
              : null
            // Show thumbs whenever we have an assistant reply paired with a
            // prior user question. Fall back to sensible defaults if the
            // provider settings haven't loaded yet — better than hiding.
            const canRate = Boolean(isAssistant && priorUser)
            const providerName = providerSettings?.provider ?? 'ollama'
            const modelName =
              providerSettings == null
                ? 'unknown'
                : providerSettings.provider === 'claude'
                  ? providerSettings.claudeModel
                  : providerSettings.ollamaModel
            return (
              <Box key={msg.id} sx={{ display: 'flex', flexDirection: 'column', gap: 0.25 }}>
                <MessageBubble role={msg.role} content={msg.content} />
                {canRate && (
                  <Box sx={{ display: 'flex', justifyContent: 'flex-start', pl: 0.5 }}>
                    <ThumbsRow
                      messageId={msg.id}
                      question={priorUser!.content}
                      response={msg.content}
                      provider={providerName}
                      model={modelName}
                      currentRating={feedbackByMessageId[msg.id]}
                      onSaved={(rating) => setFeedback(msg.id, rating)}
                    />
                  </Box>
                )}
              </Box>
            )
          })}

          {/* Tool timeline — shown while agent is calling tools */}
          {toolSteps.length > 0 && <ToolTimeline steps={toolSteps} />}

          {/* Proposed remediation actions — approve to run the fix on the server */}
          {proposedActions.length > 0 && (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
              <Typography
                sx={{
                  fontSize: tokens.font.sizeXs,
                  fontWeight: 600,
                  color: tokens.color.textMuted,
                  textTransform: 'uppercase',
                  letterSpacing: 0.5
                }}
              >
                Suggested fixes
              </Typography>
              {proposedActions.map((action) => (
                <ActionCard key={action.id} action={action} onUpdated={upsertProposedAction} />
              ))}
            </Box>
          )}

          {/* Streaming bubble — shows tokens as they arrive */}
          {streamingText && <StreamingBubble text={streamingText} loading={loading} />}

          {/* Fallback spinner when loading but no content yet */}
          {loading && !streamingText && toolSteps.length === 0 && (
            <WaitingSpinner />
          )}

          <div ref={bottomRef} />
        </Box>

        {/* Input area */}
        <Box
          sx={{
            px: 2,
            py: 1.5,
            borderTop: 1,
            borderColor: tokens.color.bgBorder,
            bgcolor: tokens.color.bgSurface,
            flexShrink: 0
          }}
        >
          <TextField
            fullWidth
            multiline
            maxRows={4}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Ask: 'servers with high CPU?' — Enter to send, Shift+Enter for new line"
            disabled={loading}
            size="small"
            sx={{ '& .MuiInputBase-input': { fontSize: tokens.font.sizeBase } }}
            slotProps={{
              input: {
                endAdornment: loading ? (
                  <Button
                    onClick={() => window.sqlSentinel.aiAgentCancel()}
                    variant="outlined"
                    color="error"
                    size="small"
                    sx={{ ml: 1, flexShrink: 0, alignSelf: 'flex-end', mb: 0.25 }}
                    startIcon={<CancelIcon fontSize="small" />}
                  >
                    Cancel
                  </Button>
                ) : (
                  <Button
                    onClick={sendMessage}
                    disabled={!input.trim()}
                    variant="contained"
                    size="small"
                    sx={{ ml: 1, flexShrink: 0, alignSelf: 'flex-end', mb: 0.25 }}
                  >
                    Send
                  </Button>
                )
              }
            }}
          />
        </Box>
      </>
    </Drawer>
  )
}

// ---------------------------------------------------------------------------
// Single chat bubble
// ---------------------------------------------------------------------------

interface MessageBubbleProps {
  role: 'user' | 'assistant'
  content: string
}

function MessageBubble({ role, content }: MessageBubbleProps): React.JSX.Element {
  const isUser = role === 'user'
  return (
    <Box sx={{ display: 'flex', justifyContent: isUser ? 'flex-end' : 'flex-start' }}>
      <Box
        sx={{
          maxWidth: '85%',
          px: 1.5,
          py: 1,
          borderRadius: isUser ? '12px 12px 2px 12px' : '12px 12px 12px 2px',
          bgcolor: isUser ? tokens.color.accentAlpha12 : tokens.color.bgSurface,
          border: isUser ? `1px solid ${tokens.color.accentAlpha40}` : '1px solid',
          borderColor: isUser ? 'transparent' : tokens.color.bgBorder,
          boxShadow: isUser ? 'none' : tokens.shadow.card
        }}
      >
        <Typography
          component="pre"
          sx={{
            fontSize: tokens.font.sizeSm,
            fontFamily: 'inherit',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            m: 0,
            color: tokens.color.textPrimary
          }}
        >
          {content}
        </Typography>
      </Box>
    </Box>
  )
}

// ---------------------------------------------------------------------------
// Tool timeline
// ---------------------------------------------------------------------------

interface ToolTimelineProps {
  steps: ToolStep[]
}

function ToolTimeline({ steps }: ToolTimelineProps): React.JSX.Element {
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      {steps.map((step, i) => (
        <Accordion
          key={i}
          disableGutters
          elevation={0}
          sx={{
            border: 1,
            borderColor: tokens.color.bgBorder,
            borderRadius: '8px !important',
            '&:before': { display: 'none' },
            bgcolor: tokens.color.bgSurface
          }}
        >
          <AccordionSummary
            expandIcon={step.output ? <ExpandMoreIcon sx={{ fontSize: 16 }} /> : undefined}
            sx={{ minHeight: 32, py: 0, px: 1.5, '& .MuiAccordionSummary-content': { my: 0.5 } }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              {step.status === 'running' ? (
                <CircularProgress size={12} />
              ) : (
                <CheckCircleOutlineIcon sx={{ fontSize: 14, color: 'success.main' }} />
              )}
              <Typography sx={{ fontSize: tokens.font.sizeXs, fontFamily: 'monospace' }}>
                {step.name}
              </Typography>
              <Chip
                label={step.status}
                size="small"
                color={step.status === 'done' ? 'success' : 'default'}
                sx={{ height: 16, fontSize: 10 }}
              />
            </Box>
          </AccordionSummary>
          {step.output && (
            <AccordionDetails sx={{ px: 1.5, pb: 1, pt: 0 }}>
              <ToolOutput output={step.output} />
            </AccordionDetails>
          )}
        </Accordion>
      ))}
    </Box>
  )
}

// ---------------------------------------------------------------------------
// Tool output (expandable)
// ---------------------------------------------------------------------------

interface ToolOutputProps {
  output: string
}

function ToolOutput({ output }: ToolOutputProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const truncated = output.length > 500
  const displayed = truncated && !expanded ? output.slice(0, 500) + '…' : output
  return (
    <Box>
      <Typography
        component="pre"
        sx={{
          fontSize: 10,
          fontFamily: 'monospace',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
          m: 0,
          color: tokens.color.textMuted,
          maxHeight: 200,
          overflowY: 'auto'
        }}
      >
        {displayed}
      </Typography>
      {truncated && (
        <Button size="small" onClick={() => setExpanded((v) => !v)} sx={{ mt: 0.5, fontSize: 10, p: 0 }}>
          {expanded ? 'show less' : 'show all'}
        </Button>
      )}
    </Box>
  )
}

// ---------------------------------------------------------------------------
// Streaming bubble
// ---------------------------------------------------------------------------

interface StreamingBubbleProps {
  text: string
  loading: boolean
}

// ---------------------------------------------------------------------------
// Waiting spinner — shown before first tool/token arrives (model cold-start)
// ---------------------------------------------------------------------------

function WaitingSpinner(): React.JSX.Element {
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    const id = setInterval(() => setElapsed((s) => s + 1), 1000)
    return () => clearInterval(id)
  }, [])

  const label =
    elapsed < 10
      ? 'Agent is starting…'
      : elapsed < 30
        ? 'Loading model, please wait…'
        : `Still loading (${elapsed}s) — Ollama may be cold-starting the model`

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, pl: 1 }}>
      <CircularProgress size={14} />
      <Typography sx={{ fontSize: tokens.font.sizeSm, color: tokens.color.textMuted, fontStyle: 'italic' }}>
        {label}
      </Typography>
    </Box>
  )
}

function StreamingBubble({ text, loading }: StreamingBubbleProps): React.JSX.Element {
  return (
    <Box sx={{ display: 'flex', justifyContent: 'flex-start' }}>
      <Box
        sx={{
          maxWidth: '85%',
          px: 1.5,
          py: 1,
          borderRadius: '12px 12px 12px 2px',
          bgcolor: tokens.color.bgSurface,
          border: 1,
          borderColor: tokens.color.bgBorder,
          boxShadow: tokens.shadow.card
        }}
      >
        <Typography
          component="pre"
          sx={{
            fontSize: tokens.font.sizeSm,
            fontFamily: 'inherit',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            m: 0,
            color: tokens.color.textPrimary
          }}
        >
          {text}
          {loading && (
            <Box
              component="span"
              sx={{
                display: 'inline-block',
                width: 8,
                height: '1em',
                bgcolor: tokens.color.textPrimary,
                ml: '2px',
                verticalAlign: 'text-bottom',
                animation: 'blink 1s step-end infinite',
                '@keyframes blink': { '0%,100%': { opacity: 1 }, '50%': { opacity: 0 } }
              }}
            />
          )}
        </Typography>
      </Box>
    </Box>
  )
}
