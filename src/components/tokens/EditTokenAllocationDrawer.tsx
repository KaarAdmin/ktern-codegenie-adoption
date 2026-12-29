'use client'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Drawer, Popconfirm, Segmented, Spin } from 'antd'
import { Button } from '@/components/ui/Button'
import {
  getAdoptionInsights,
  getUserAllocation,
  UserAllocationTooLargeError,
  updateBudgetScope,
  updateUserBudgets,
} from '@/lib/api'
import { formatCurrency } from '@/lib/utils'
import { BudgetScope, TokenAllocationProject, UserAllocationUser } from '@/types'
import { useToast } from '@/contexts/ToastContext'
import { Search, ArrowUp, ArrowDown, ArrowUpDown, Pencil, Check, Wallet, Activity, PiggyBank, DollarSign, Plus, Divide, Info, X, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react'

interface EditTokenAllocationDrawerProps {
  project: TokenAllocationProject | null
  onClose: () => void
  onSave: (
    project: TokenAllocationProject,
    payload: { isCodeGenie?: boolean; allocatedCost?: number }
  ) => Promise<void>
  onError: (message: string) => void
}

const PAGE_SIZE = 100
type SortKey = 'user' | 'used' | 'usage' | 'budget'

export function EditTokenAllocationDrawer({
  project,
  onClose,
  onSave,
  onError,
}: EditTokenAllocationDrawerProps) {
  const { showSuccess, showWarning, showError } = useToast()
  const [subscribed, setSubscribed] = useState(false)
  const [costInput, setCostInput] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [saving, setSaving] = useState(false)

  // Budget scope + per-user state
  const [scope, setScope] = useState<BudgetScope | null>(null)
  const [switching, setSwitching] = useState(false)
  const [users, setUsers] = useState<UserAllocationUser[]>([])
  const [usersLoading, setUsersLoading] = useState(false)
  const [usersError, setUsersError] = useState<string | null>(null)
  const [tooLarge, setTooLarge] = useState(false)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  // Text being typed in "Go to"; null means the box mirrors the current page.
  const [gotoDraft, setGotoDraft] = useState<string | null>(null)
  // Identifies the latest user load so a slower, older one is ignored.
  const loadSeq = useRef(0)
  // False until every server page has arrived once for the open project.
  const [allLoaded, setAllLoaded] = useState(false)
  const allLoadedRef = useRef(false)
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' } | null>(null)
  // userId -> draft input text (only for edited rows; persists across pages)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [fillInput, setFillInput] = useState('')
  const [fillMode, setFillMode] = useState<'cap' | 'buffer' | 'split'>('cap')
  const [fillError, setFillError] = useState<string | null>(null)

  const projectId = project?._id

  // Total used to date, from the insights API filtered to this project.
  const [usedTotal, setUsedTotal] = useState<number | null>(null)
  const [usedLoading, setUsedLoading] = useState(false)
  const [usedError, setUsedError] = useState(false)
  const [confirmSwitchOpen, setConfirmSwitchOpen] = useState(false)
  const [editingBudget, setEditingBudget] = useState(false)

  useEffect(() => {
    if (!projectId) return
    let cancelled = false
    setUsedLoading(true)
    setUsedError(false)
    setUsedTotal(null)
    getAdoptionInsights({ projectIds: [projectId], granularity: 'all' })
      .then((res) => !cancelled && setUsedTotal(res.cards?.totalCost ?? 0))
      .catch(() => !cancelled && setUsedError(true))
      .finally(() => !cancelled && setUsedLoading(false))
    return () => {
      cancelled = true
    }
  }, [projectId])

  // Reset everything when a different project is opened.
  useEffect(() => {
    if (project) {
      setSubscribed(project.isCodeGenie)
      setCostInput(project.allocatedCost != null ? String(project.allocatedCost) : '')
      setConfirmed(false)
      setSaving(false)
      setEditingBudget(false)
      setConfirmSwitchOpen(false)
      setScope(null)
      setUsers([])
      allLoadedRef.current = false
      setAllLoaded(false)
      setSort(null)
      setUsersError(null)
      setSearch('')
      setPage(1)
      setDrafts({})
      setSelected(new Set())
      setFillInput('')
      setFillError(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?._id])

  // Loads every server page (100 users each). The first load shows users as they arrive;
  // reloads keep the current full list until the new one is complete.
  const loadUsers = useCallback(async () => {
    const seq = ++loadSeq.current
    if (!projectId) return
    setUsersLoading(true)
    setUsersError(null)
    setTooLarge(false)
    try {
      const res = await getUserAllocation(projectId, (partial) => {
        if (seq !== loadSeq.current) return false // drawer closed or project changed
        if (!allLoadedRef.current) {
          setScope(partial.budgetScope)
          setUsers(partial.users)
        }
        return true
      })
      if (seq !== loadSeq.current) return null
      allLoadedRef.current = true
      setAllLoaded(true)
      setScope(res.budgetScope)
      setUsers(res.users ?? [])
      return res.users ?? []
    } catch (err) {
      if (seq !== loadSeq.current) return null
      // Never keep a partial or stale list on screen when the full list is unavailable.
      if (err instanceof UserAllocationTooLargeError) {
        setUsers([])
        setSelected(new Set())
        setDrafts({})
      }
      setUsersError(err instanceof Error ? err.message : 'Failed to load users')
      setTooLarge(err instanceof UserAllocationTooLargeError)
      return null
    } finally {
      if (seq === loadSeq.current) setUsersLoading(false)
    }
  }, [projectId])

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return users
    return users.filter(
      (u) => u.name.toLowerCase().includes(q) || (u.email ?? '').toLowerCase().includes(q)
    )
  }, [users, search])
  const totalUsers = filteredUsers.length
  const totalPages = Math.ceil(totalUsers / PAGE_SIZE)
  const currentPage = Math.min(page, Math.max(totalPages, 1))
  // Sorting uses saved values (not in-progress drafts) so rows don't move while typing.
  const sortedUsers = useMemo(() => {
    if (!sort) return filteredUsers
    const budgetOf = (u: UserAllocationUser) => (u.hasBudget ? u.allocatedAmount : null)
    const usageOf = (u: UserAllocationUser) =>
      u.hasBudget && u.allocatedAmount > 0 ? u.usedAmount / u.allocatedAmount : null
    const valueOf = (u: UserAllocationUser): string | number | null =>
      sort.key === 'user' ? u.name.toLowerCase()
        : sort.key === 'used' ? u.usedAmount
        : sort.key === 'usage' ? usageOf(u)
        : budgetOf(u)
    const dir = sort.dir === 'asc' ? 1 : -1
    return [...filteredUsers].sort((a, b) => {
      const va = valueOf(a)
      const vb = valueOf(b)
      // Users with no value always sort last, whatever the direction.
      if (va == null && vb == null) return 0
      if (va == null) return 1
      if (vb == null) return -1
      if (typeof va === 'string' && typeof vb === 'string') {
        return dir * va.localeCompare(vb, undefined, { sensitivity: 'base', numeric: true })
      }
      return dir * ((va as number) - (vb as number))
    })
  }, [filteredUsers, sort])
  const pageUsers = useMemo(
    () => sortedUsers.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE),
    [sortedUsers, currentPage]
  )
  const sortAria = (key: SortKey): 'ascending' | 'descending' | 'none' =>
    sort?.key !== key ? 'none' : sort.dir === 'asc' ? 'ascending' : 'descending'
  const SortIcon = ({ col }: { col: SortKey }) =>
    sort?.key !== col ? <ArrowUpDown className="h-3 w-3 text-gray-300" aria-hidden />
      : sort.dir === 'asc' ? <ArrowUp className="h-3 w-3 text-blue-600" aria-hidden />
      : <ArrowDown className="h-3 w-3 text-blue-600" aria-hidden />
  const toggleSort = (key: SortKey) => {
    setSort((prev) =>
      !prev || prev.key !== key ? { key, dir: 'asc' } : prev.dir === 'asc' ? { key, dir: 'desc' } : null
    )
    setPage(1)
  }

  useEffect(() => {
    loadUsers()
  }, [loadUsers])

  // ----- Project-level form -----
  const alreadySubscribed = project?.isCodeGenie ?? false
  const parsedCost = useMemo(() => {
    const trimmed = costInput.trim()
    if (trimmed === '') return null
    const n = Number(trimmed)
    return Number.isFinite(n) ? n : NaN
  }, [costInput])
  const costIsInvalid = parsedCost != null && (Number.isNaN(parsedCost) || parsedCost < 0)

  const payload = useMemo(() => {
    if (!project) return {}
    const body: { isCodeGenie?: boolean; allocatedCost?: number } = {}
    if (subscribed && !project.isCodeGenie) body.isCodeGenie = true
    if (parsedCost != null && !Number.isNaN(parsedCost) && parsedCost !== project.allocatedCost) {
      body.allocatedCost = parsedCost
    }
    return body
  }, [project, subscribed, parsedCost])

  const hasChanges = Object.keys(payload).length > 0
  // ----- Scope switch -----
  const switchToUser = async () => {
    if (!projectId) return
    setSwitching(true)
    try {
      const res = await updateBudgetScope(projectId)
      setScope(res.budgetScope)
      showSuccess(res.changed ? 'Budget scope switched to user' : 'Budget scope is already user')
      res.warnings?.forEach((w) => showWarning(w.message))
      setPage(1)
      const loaded = await loadUsers()
      // Pre-fill each unset budget with the user's current usage. UI only; nothing is
      // sent until the admin presses Submit.
      if (loaded) {
        const prefill: Record<string, string> = {}
        loaded.forEach((u) => {
          // A stored 0 is treated like "unset": the backend can report 0 with hasBudget true.
          if (!u.hasBudget || u.allocatedAmount === 0) prefill[u.userId] = String(Math.round(u.usedAmount * 100) / 100)
        })
        setDrafts((prev) => ({ ...prefill, ...prev }))
      }
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Failed to switch budget scope')
    } finally {
      setSwitching(false)
    }
  }

  // ----- Per-user budgets -----
  const parseBudget = (text: string): number | null => {
    const t = text.trim()
    if (t === '') return null
    const n = Number(t)
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null
  }

  const dirtyItems = useMemo(() => {
    const items: { userId: string; budget: number }[] = []
    let invalid = 0
    Object.entries(drafts).forEach(([userId, text]) => {
      if (text.trim() === '') return // cleared field: discard the edit
      const budget = parseBudget(text)
      if (budget == null) {
        invalid++
        return
      }
      items.push({ userId, budget })
    })
    return { items, invalid }
  }, [drafts])

  // Drop drafts equal to the stored value from the changed list.
  const changedItems = useMemo(() => {
    const stored = new Map(users.map((u) => [u.userId, u]))
    return dirtyItems.items.filter((i) => {
      const u = stored.get(i.userId)
      return !u || !u.hasBudget || u.allocatedAmount !== i.budget
    })
  }, [dirtyItems, users])

  /** Sends the edited user budgets. Returns true when every item was applied. */
  const saveUserBudgets = async (): Promise<boolean> => {
    if (!projectId || changedItems.length === 0) return true
    const res = await updateUserBudgets(projectId, changedItems)
    const { updated, notFound, invalid } = res.counts
    if (notFound + invalid > 0) {
      const failed = res.results.filter((r) => r.error).map((r) => r.error)
      showWarning(`${updated} updated, ${notFound + invalid} failed: ${failed.join(', ')}`)
      // Keep drafts only for items that failed so the admin can fix them.
      const failedIds = new Set(res.results.filter((r) => r.error).map((r) => r.userId))
      setDrafts((prev) => {
        const next: Record<string, string> = {}
        Object.entries(prev).forEach(([id, v]) => {
          if (failedIds.has(id)) next[id] = v
        })
        return next
      })
      await loadUsers()
      return false
    }
    return true
  }

  const noCeiling = project?.allocatedCost == null
  const busy = saving || switching

  const switchEnabled = !noCeiling
  const effectiveAllocated =
    parsedCost != null && !Number.isNaN(parsedCost) ? parsedCost : project?.allocatedCost ?? null
  const tokensLeft =
    effectiveAllocated != null && usedTotal != null ? effectiveAllocated - usedTotal : null
  const card = 'rounded-lg border px-4 py-3 shadow-sm'
  // The scope toggle stays in a loading state until every request has finished.
  const toggleLoading = usersLoading || usedLoading || switching

  const commitGoto = () => {
    const n = Math.trunc(Number(gotoDraft))
    if (gotoDraft !== null && n >= 1) setPage(Math.min(n, Math.max(totalPages, 1)))
    setGotoDraft(null)
  }
  // ----- Per-user limits -----
  // A user's budget caps their total spend, so used amount counts against it.
  // Headroom (budget - used) is drawn from the project's remaining pool (tokensLeft).
  // A user's max = their used amount + whatever the other users have not claimed.
  const round2 = (n: number) => Math.round(n * 100) / 100
  const effectiveBudget = (u: UserAllocationUser): number => {
    const d = drafts[u.userId]
    if (d !== undefined && d.trim() !== '') {
      const n = parseBudget(d)
      if (n != null) return n
    }
    return u.hasBudget ? u.allocatedAmount : 0
  }
  const headroom = (u: UserAllocationUser) => Math.max(effectiveBudget(u) - u.usedAmount, 0)
  const totalHeadroom = users.reduce((sum, u) => sum + headroom(u), 0)
  /** Max budget for a user, or null when the pool can't be computed yet. */
  const maxBudgetFor = (u: UserAllocationUser): number | null => {
    if (tokensLeft == null || !allLoaded) return null
    const othersClaimed = totalHeadroom - headroom(u)
    return round2(u.usedAmount + Math.max(tokensLeft - othersClaimed, 0))
  }
  const isOverLimit = (u: UserAllocationUser): boolean => {
    const d = drafts[u.userId]
    if (d === undefined) return false
    const n = parseBudget(d)
    const max = maxBudgetFor(u)
    if (n == null || max == null) return false
    // Keeping the stored value is always allowed.
    if (u.hasBudget && u.allocatedAmount === n) return false
    return n > max + 0.001
  }
  const overLimitCount = users.filter(isOverLimit).length

  // ----- Quick fill -----
  // Targets: the selected users if any are ticked, otherwise every user matching the search.
  const selectedUsers = users.filter((u) => selected.has(u.userId))
  const fillTargets = selectedUsers.length > 0 ? selectedUsers : filteredUsers
  const fillTargetLabel =
    selectedUsers.length > 0 ? `${selectedUsers.length} selected` : `all ${filteredUsers.length}`
  const fillAmount = parseBudget(fillInput)

  const unsetUsers = filteredUsers.filter((u) => !u.hasBudget)
  // Unassigned pool available to the targets (their own current headroom is released first).
  const targetsCurrentHeadroom = fillTargets.reduce((sum, u) => sum + headroom(u), 0)
  const poolForTargets =
    tokensLeft != null ? Math.max(tokensLeft - (totalHeadroom - targetsCurrentHeadroom), 0) : null
  const splitShare =
    poolForTargets != null && fillTargets.length > 0
      ? Math.floor((poolForTargets / fillTargets.length) * 100) / 100
      : null

  const canApplyFill =
    allLoaded && fillTargets.length > 0 && (fillMode === 'split' ? splitShare != null : fillAmount != null)

  const applyQuickFill = () => {
    if (!canApplyFill) return
    const next: Record<string, number> = {}
    fillTargets.forEach((u) => {
      if (fillMode === 'cap') next[u.userId] = round2(fillAmount as number)
      else if (fillMode === 'buffer') next[u.userId] = round2(u.usedAmount + (fillAmount as number))
      else next[u.userId] = round2(u.usedAmount + (splitShare as number))
    })
    // Same pool check as manual edits: the new headroom must fit in the unallocated pool.
    if (poolForTargets != null) {
      const newHeadroom = fillTargets.reduce(
        (sum, u) => sum + Math.max(next[u.userId] - u.usedAmount, 0),
        0
      )
      if (newHeadroom > poolForTargets + 0.001) {
        setFillError(
          `Not applied: needs ${formatCurrency(newHeadroom)} of headroom but only ${formatCurrency(
            poolForTargets
          )} is available for these users.`
        )
        return
      }
    }
    setFillError(null)
    setDrafts((prev) => {
      const out = { ...prev }
      Object.entries(next).forEach(([id, v]) => (out[id] = String(v)))
      return out
    })
  }

  const allFilteredSelected =
    filteredUsers.length > 0 && filteredUsers.every((u) => selected.has(u.userId))
  const someFilteredSelected = filteredUsers.some((u) => selected.has(u.userId))
  const toggleAll = () =>
    setSelected((prev) => {
      const out = new Set(prev)
      if (allFilteredSelected) filteredUsers.forEach((u) => out.delete(u.userId))
      else filteredUsers.forEach((u) => out.add(u.userId))
      return out
    })
  const toggleOne = (id: string) =>
    setSelected((prev) => {
      const out = new Set(prev)
      if (out.has(id)) out.delete(id)
      else out.add(id)
      return out
    })

  // ----- Single submit: project settings first, then user budgets -----
  const hasUserChanges = scope === 'user' && changedItems.length > 0
  const canSubmit =
    (hasChanges || hasUserChanges) &&
    (!hasUserChanges || allLoaded) &&
    !costIsInvalid &&
    dirtyItems.invalid === 0 &&
    overLimitCount === 0 &&
    confirmed &&
    !saving &&
    !switching

  const handleSubmit = async () => {
    if (!project || !canSubmit) return
    setSaving(true)
    try {
      // Project budget goes first: raising it may be what makes the user budgets fit.
      if (hasChanges) await onSave(project, payload)
      if (hasUserChanges) {
        const ok = await saveUserBudgets()
        if (!ok) {
          setSaving(false)
          return
        }
        showSuccess(`Budgets saved for ${changedItems.length} user${changedItems.length > 1 ? 's' : ''}`)
      }
      onClose()
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to update token allocation')
      setSaving(false)
    }
  }

  const leftNegative = tokensLeft != null && tokensLeft < 0
  const cardAllocated = `${card} border-blue-100 bg-gradient-to-br from-blue-50 to-white`
  const cardUsed = `${card} border-amber-100 bg-gradient-to-br from-amber-50 to-white`
  const cardLeft = `${card} ${
    leftNegative
      ? 'border-red-100 from-red-50'
      : 'border-emerald-100 from-emerald-50'
  } bg-gradient-to-br to-white`
  const loadError = (
    <div role="alert" className="rounded-lg border border-red-100 bg-red-50 p-3 text-xs text-red-600">
      {usersError}{' '}
      {!tooLarge && (
        <button type="button" className="underline" onClick={loadUsers}>
          Retry
        </button>
      )}
    </div>
  )

  const chip = (tone: string, icon: React.ReactNode) => (
    <span className={`inline-flex h-6 w-6 items-center justify-center rounded-md ${tone}`}>{icon}</span>
  )

  return (
    <Drawer
      open={!!project}
      onClose={() => !busy && onClose()}
      width="70vw"
      maskClosable={!busy}
      destroyOnClose
      title={
        project && (
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="truncate text-base font-semibold text-gray-900">{project.projectName}</div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-normal text-gray-500">
                <span>
                  Project ID: <span className="font-medium text-gray-700">{project.projectID}</span>
                </span>
                <span>
                  Internal ID: <span className="font-mono text-[11px] text-gray-600">{project._id}</span>
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className={`text-sm font-medium ${subscribed ? 'text-emerald-700' : 'text-gray-500'}`}>
                {subscribed ? 'Subscribed' : 'Not subscribed'}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={subscribed}
                disabled={alreadySubscribed}
                onClick={() => !alreadySubscribed && setSubscribed(true)}
                title={
                  alreadySubscribed
                    ? 'Subscription is already enabled and cannot be disabled'
                    : 'Enable subscription (permanent)'
                }
                className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 ${
                  subscribed ? 'bg-emerald-500' : 'bg-gray-300'
                } ${alreadySubscribed ? 'cursor-not-allowed opacity-80' : 'cursor-pointer'}`}
              >
                <span
                  className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                    subscribed ? 'translate-x-5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>
          </div>
        )
      }
      footer={
        <div className="flex items-center justify-between gap-4">
          <label className="flex items-center gap-2 text-xs text-amber-800">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            I confirm these changes to the subscription and budgets.
          </label>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button size="sm" onClick={handleSubmit} disabled={!canSubmit} loading={saving}>
              Submit
            </Button>
          </div>
        </div>
      }
    >
      {project && (
        <div className="space-y-5">
          {/* Summary cards */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className={cardAllocated}>
              <div className="flex items-center justify-between text-xs font-medium text-blue-700">
                <span className="flex items-center gap-2">
                  {chip('bg-blue-100 text-blue-600', <Wallet className="h-3.5 w-3.5" />)}
                  Total allocated
                </span>
                <button
                  type="button"
                  onClick={() => setEditingBudget((v) => !v)}
                  aria-label={editingBudget ? 'Done editing project budget' : 'Edit project budget'}
                  title={editingBudget ? 'Done' : 'Edit project budget'}
                  className="rounded p-1 text-blue-400 transition-colors hover:bg-blue-100 hover:text-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                >
                  {editingBudget ? <Check className="h-3.5 w-3.5" /> : <Pencil className="h-3.5 w-3.5" />}
                </button>
              </div>
              {editingBudget ? (
                <>
                  <input
                    id="allocated-cost"
                    type="number"
                    min={0}
                    step="any"
                    inputMode="decimal"
                    autoFocus
                    value={costInput}
                    onChange={(e) => setCostInput(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && setEditingBudget(false)}
                    placeholder="e.g. 50"
                    aria-label="Project budget"
                    className={`mt-1 w-full rounded-md border bg-white px-2 py-1 text-sm text-gray-800 focus:outline-none focus:ring-1 ${
                      costIsInvalid
                        ? 'border-red-400 focus:border-red-500 focus:ring-red-500'
                        : 'border-gray-200 focus:border-blue-500 focus:ring-blue-500'
                    }`}
                  />
                  {costIsInvalid && <p className="mt-1 text-xs text-red-500">Enter a valid amount of 0 or more.</p>}
                </>
              ) : (
                <div className="mt-1 text-lg font-semibold text-gray-900">
                  {parsedCost != null && !Number.isNaN(parsedCost)
                    ? formatCurrency(parsedCost)
                    : project.allocatedCost != null && parsedCost === null
                      ? formatCurrency(project.allocatedCost)
                      : 'Not set'}
                  {payload.allocatedCost !== undefined && (
                    <span className="ml-2 text-[10px] font-normal text-amber-600">unsaved</span>
                  )}
                </div>
              )}
            </div>
            <div className={cardUsed}>
              <div className="flex items-center gap-2 text-xs font-medium text-amber-700">
                {chip('bg-amber-100 text-amber-600', <Activity className="h-3.5 w-3.5" />)}
                Total used
              </div>
              {usedLoading ? (
                <div className="mt-2 h-6 w-20 animate-pulse rounded bg-gray-100" />
              ) : usedError ? (
                <div className="mt-1 text-sm text-red-500">Unavailable</div>
              ) : (
                <div className="mt-1 text-lg font-semibold text-gray-900">
                  {formatCurrency(usedTotal ?? 0)}
                </div>
              )}
            </div>
            <div className={cardLeft}>
              <div
                className={`flex items-center gap-2 text-xs font-medium ${
                  leftNegative ? 'text-red-700' : 'text-emerald-700'
                }`}
              >
                {chip(
                  leftNegative ? 'bg-red-100 text-red-600' : 'bg-emerald-100 text-emerald-600',
                  <PiggyBank className="h-3.5 w-3.5" />
                )}
                Tokens left
              </div>
              {usedLoading ? (
                <div className="mt-2 h-6 w-20 animate-pulse rounded bg-gray-100" />
              ) : tokensLeft == null ? (
                <div className="mt-1 text-lg font-semibold text-gray-400">-</div>
              ) : (
                <div
                  className={`mt-1 text-lg font-semibold ${tokensLeft < 0 ? 'text-red-600' : 'text-emerald-600'}`}
                >
                  {formatCurrency(tokensLeft)}
                </div>
              )}
            </div>
          </div>

          {/* Budget allocation */}
          <section className="rounded-lg border border-gray-100 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-gray-900">Budget allocation</h3>
                <p className="text-xs text-gray-500">
                  {scope === 'user'
                    ? 'Each user has an individual budget. The total cannot exceed the project budget.'
                    : 'One budget is shared by the whole project.'}
                </p>
              </div>
              <Spin size="small" spinning={toggleLoading}>
                <Popconfirm
                  open={confirmSwitchOpen}
                  title="Switch to user budgets?"
                  description="This cannot be reverted here. Users without a budget will be blocked until one is set."
                  okText="Switch"
                  onConfirm={() => {
                    setConfirmSwitchOpen(false)
                    switchToUser()
                  }}
                  onCancel={() => setConfirmSwitchOpen(false)}
                >
                  <span>
                    <Segmented
                      value={scope ?? ''}
                      disabled={toggleLoading || scope === null}
                      options={[
                        { label: 'Project', value: 'project', disabled: scope === 'user' },
                        { label: 'User', value: 'user' },
                      ]}
                      onChange={(val) => {
                        if (val !== 'user' || scope === 'user') return
                        if (!switchEnabled) {
                          showWarning('Set and save a project budget before switching to user budgets.')
                          return
                        }
                        setConfirmSwitchOpen(true)
                      }}
                    />
                  </span>
                </Popconfirm>
              </Spin>
            </div>

            {/* While the scope is unknown the user section below is hidden, so show load errors here. */}
            {scope !== 'user' && usersError && <div className="mt-3">{loadError}</div>}

            {/* User budgets (user scope only) */}
            {scope === 'user' && (
              <div className="mt-4 border-t border-gray-100 pt-4">
              <div className="mb-2 flex items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <h3 className="text-sm font-medium text-gray-700">User budgets ({totalUsers}{!allLoaded && ' loaded so far'})</h3>
                  {tokensLeft != null && allLoaded && (
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                        tokensLeft - totalHeadroom < 0
                          ? 'bg-red-50 text-red-600'
                          : 'bg-emerald-50 text-emerald-700'
                      }`}
                      title="Tokens left minus the headroom (budget - used) given to users, including unsaved edits"
                    >
                      Unallocated: {formatCurrency(tokensLeft - totalHeadroom)}
                    </span>
                  )}
                </div>
                <div className="relative w-56">
                  <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
                  <input
                    type="text"
                    value={search}
                    disabled={!allLoaded}
                    onChange={(e) => {
                      setSearch(e.target.value)
                      setPage(1)
                    }}
                    placeholder={allLoaded ? 'Search name or email' : 'Search after loading'}
                    className="w-full rounded-md border border-gray-200 py-1.5 pl-8 pr-2 text-xs focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>
              </div>

              {usersError ? (
                loadError
              ) : (
                <>
                <div className="mb-3 rounded-xl border border-indigo-100 bg-indigo-50/50 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-gray-700">
                      <span className="rounded-md bg-indigo-600 px-2 py-0.5 font-semibold text-white">
                        {selectedUsers.length > 0 ? `${selectedUsers.length} selected` : `All ${filteredUsers.length}`}
                      </span>
                      Choose how to calculate budgets for {selectedUsers.length > 0 ? 'selected' : 'all'} users:
                    </div>
                    <div className="flex items-center gap-4 text-xs">
                      {allLoaded && unsetUsers.length > 0 && (
                        <button
                          type="button"
                          className="font-medium text-indigo-700 underline"
                          onClick={() => setSelected(new Set(unsetUsers.map((u) => u.userId)))}
                        >
                          Switch to unset only ({unsetUsers.length})
                        </button>
                      )}
                      {selectedUsers.length > 0 && (
                        <button
                          type="button"
                          className="flex items-center gap-1 text-gray-600 hover:text-gray-900"
                          onClick={() => setSelected(new Set())}
                        >
                          <X className="h-3 w-3" /> Clear selection
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="my-3 border-t border-indigo-100" />
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="inline-flex rounded-lg border border-gray-200 bg-white p-0.5">
                      {([
                        ['cap', 'Set exact cap', DollarSign],
                        ['buffer', 'Add buffer to Used', Plus],
                        ['split', 'Split pool evenly', Divide],
                      ] as const).map(([key, label, Icon]) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() => {
                            setFillMode(key)
                            setFillError(null)
                          }}
                          className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                            fillMode === key
                              ? 'bg-indigo-600 text-white shadow-sm'
                              : 'text-gray-600 hover:bg-gray-50'
                          }`}
                        >
                          <Icon className="h-3.5 w-3.5" />
                          {label}
                        </button>
                      ))}
                    </div>
                    <div className="flex items-center gap-2">
                      {fillMode === 'split' ? (
                        <span className="rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs text-gray-600">
                          Pool share:{' '}
                          <span className="font-semibold text-gray-900">
                            {splitShare != null ? formatCurrency(splitShare) : '-'}
                          </span>{' '}
                          / user
                        </span>
                      ) : (
                        <input
                          type="number"
                          min={0}
                          step="any"
                          inputMode="decimal"
                          value={fillInput}
                          onChange={(e) => {
                            setFillInput(e.target.value)
                            setFillError(null)
                          }}
                          placeholder={fillMode === 'cap' ? 'Cap ($)' : 'Buffer ($)'}
                          aria-label="Quick fill amount"
                          className="w-28 rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                        />
                      )}
                      <button
                        type="button"
                        disabled={!canApplyFill}
                        onClick={applyQuickFill}
                        className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 disabled:pointer-events-none disabled:opacity-50"
                      >
                        <Check className="h-3.5 w-3.5" />
                        {fillMode === 'split'
                          ? `Assign ${splitShare != null ? formatCurrency(splitShare) : '-'} each`
                          : fillMode === 'cap'
                            ? `Assign ${fillAmount != null ? formatCurrency(fillAmount) : '-'} each`
                            : `Add ${fillAmount != null ? formatCurrency(fillAmount) : '-'} to used`}
                      </button>
                    </div>
                  </div>
                  <div className="mt-3 flex items-start gap-2 rounded-lg border border-indigo-100 bg-white/70 px-3 py-2 text-xs text-indigo-900">
                    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-500" />
                    <p>
                      {fillMode === 'cap' && (
                        <>
                          <b>Exact cap:</b> sets the budget of {fillTargets.length} user
                          {fillTargets.length === 1 ? '' : 's'} to the amount you enter.
                        </>
                      )}
                      {fillMode === 'buffer' && (
                        <>
                          <b>Buffer:</b> sets each budget to the user&apos;s used amount plus the amount you enter.
                        </>
                      )}
                      {fillMode === 'split' && (
                        <>
                          <b>Even distribution:</b> divides the unallocated funds equally across {fillTargets.length}{' '}
                          user{fillTargets.length === 1 ? '' : 's'} (
                          {splitShare != null ? formatCurrency(splitShare) : '-'} each on top of what they have used).
                        </>
                      )}{' '}
                      Nothing is saved until you press Submit.
                    </p>
                  </div>
                  {fillError && <p className="mt-2 text-xs text-red-600">{fillError}</p>}
                </div>
                <div className="overflow-hidden rounded-lg border border-gray-100">
                  <table className="w-full table-fixed text-xs">
                    <colgroup>
                      <col className="w-[5%]" />
                      <col className="w-[29%]" />
                      <col className="w-[13%]" />
                      <col className="w-[28%]" />
                      <col className="w-[25%]" />
                    </colgroup>
                    <thead className="bg-gray-50 text-left text-gray-500">
                      <tr>
                        <th className="py-2.5 pl-4">
                          <input
                            type="checkbox"
                            aria-label="Select all users"
                            disabled={!allLoaded}
                            checked={allFilteredSelected}
                            ref={(el) => {
                              if (el) el.indeterminate = !allFilteredSelected && someFilteredSelected
                            }}
                            onChange={toggleAll}
                            className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                          />
                        </th>
                        <th className="px-4 py-2.5" aria-sort={sortAria('user')}>
                          <button
                            type="button"
                            onClick={() => toggleSort('user')}
                            disabled={!allLoaded}
                            className="inline-flex items-center gap-1 font-medium hover:text-gray-800"
                          >
                            User
                            <SortIcon col="user" />
                          </button>
                        </th>
                        <th className="px-4 py-2.5 text-right" aria-sort={sortAria('used')}>
                          <button
                            type="button"
                            onClick={() => toggleSort('used')}
                            disabled={!allLoaded}
                            className="inline-flex items-center gap-1 font-medium hover:text-gray-800"
                          >
                            Used
                            <SortIcon col="used" />
                          </button>
                        </th>
                        <th className="px-4 py-2.5" aria-sort={sortAria('usage')}>
                          <button
                            type="button"
                            onClick={() => toggleSort('usage')}
                            disabled={!allLoaded}
                            className="inline-flex items-center gap-1 font-medium hover:text-gray-800"
                          >
                            Usage
                            <SortIcon col="usage" />
                          </button>
                        </th>
                        <th className="px-4 py-2.5" aria-sort={sortAria('budget')}>
                          <button
                            type="button"
                            onClick={() => toggleSort('budget')}
                            disabled={!allLoaded}
                            className="inline-flex items-center gap-1 font-medium hover:text-gray-800"
                          >
                            Budget ($)
                            <SortIcon col="budget" />
                          </button>
                        </th>
                      </tr>
                    </thead>
                    <tbody className={usersLoading && allLoaded ? 'opacity-50' : ''}>
                      {pageUsers.length === 0 && !usersLoading && (
                        <tr>
                          <td colSpan={5} className="px-4 py-6 text-center text-gray-400">
                            No users found.
                          </td>
                        </tr>
                      )}
                      {pageUsers.map((u) => {
                        const draft = drafts[u.userId]
                        const value = draft ?? (u.hasBudget ? String(u.allocatedAmount) : '')
                        const over = isOverLimit(u)
                        const budgetNow = effectiveBudget(u)
                        const pct = budgetNow > 0 ? (u.usedAmount / budgetNow) * 100 : 0
                        const max = maxBudgetFor(u)
                        const invalid = (draft !== undefined && draft.trim() !== '' && parseBudget(draft) == null) || over
                        return (
                          <tr
                            key={u.userId}
                            className={`border-t border-gray-100 ${selected.has(u.userId) ? 'bg-blue-50/40' : ''}`}
                          >
                            <td className="py-3 pl-4 align-middle">
                              <input
                                type="checkbox"
                                aria-label={`Select ${u.name}`}
                                checked={selected.has(u.userId)}
                                onChange={() => toggleOne(u.userId)}
                                className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                              />
                            </td>
                            <td className="px-4 py-3 align-middle">
                              <div className="flex items-center gap-2 font-medium text-gray-800">
                                <span
                                  role="img"
                                  aria-label={u.active ? 'Active' : 'Inactive'}
                                  title={u.active ? 'Active' : 'Inactive'}
                                  className={`h-2 w-2 shrink-0 rounded-full ${
                                    u.active ? 'bg-emerald-500' : 'bg-red-500'
                                  }`}
                                />
                                <span className="break-words">{u.name}</span>
                                {u.inviteStatus?.toLowerCase() === 'invited' && (
                                  <span className="shrink-0 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-700">
                                    Invited
                                  </span>
                                )}
                              </div>
                              <div className="break-all pl-4 text-gray-400">{u.email ?? '-'}</div>
                            </td>
                            <td className="px-4 py-3 text-right align-middle font-medium text-gray-700">
                              {formatCurrency(u.usedAmount)}
                            </td>
                            <td className="px-4 py-3 align-middle">
                              {budgetNow > 0 ? (
                                <div>
                                  <div className="flex items-center justify-between text-[10px] text-gray-500">
                                    <span className={`font-semibold ${pct >= 100 ? 'text-red-600' : pct >= 80 ? 'text-amber-600' : 'text-emerald-600'}`}>
                                      {Math.round(pct)}%
                                    </span>
                                    <span>of {formatCurrency(budgetNow)}</span>
                                  </div>
                                  <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-gray-100">
                                    <div
                                      className={`h-full rounded-full transition-all duration-300 ${
                                        pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-emerald-500'
                                      }`}
                                      style={{ width: `${Math.min(pct, 100)}%` }}
                                      role="progressbar"
                                      aria-valuenow={Math.round(pct)}
                                      aria-valuemin={0}
                                      aria-valuemax={100}
                                    />
                                  </div>
                                </div>
                              ) : (
                                <div>
                                  <div className="text-[10px] text-gray-400">No budget set</div>
                                  <div className="mt-1 h-2 w-full rounded-full bg-gray-100" />
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3 align-middle">
                              <input
                                type="number"
                                min={0}
                                max={max ?? undefined}
                                step="any"
                                inputMode="decimal"
                                value={value}
                                placeholder="Not set"
                                aria-label={`Budget for ${u.name}`}
                                onChange={(e) =>
                                  setDrafts((prev) => ({ ...prev, [u.userId]: e.target.value }))
                                }
                                className={`w-full rounded-md border px-2 py-1 text-xs focus:outline-none focus:ring-1 ${
                                  invalid
                                    ? 'border-red-400 focus:ring-red-500'
                                    : 'border-gray-200 focus:border-blue-500 focus:ring-blue-500'
                                }`}
                              />
                              {max != null && (
                                <div className={`mt-0.5 text-[10px] ${over ? 'text-red-500' : 'text-gray-400'}`}>
                                  Max {formatCurrency(max)}
                                </div>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
                </>
              )}

              <div className="mt-3 flex items-start justify-between gap-2 text-xs text-gray-500">
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" aria-label="First page" title="First page" disabled={currentPage <= 1} onClick={() => setPage(1)}>
                    <ChevronsLeft className="h-4 w-4" aria-hidden />
                  </Button>
                  <Button variant="outline" size="sm" aria-label="Previous page" title="Previous page" disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}>
                    <ChevronLeft className="h-4 w-4" aria-hidden />
                  </Button>
                  <span>
                    Page {totalPages === 0 ? 0 : currentPage} / {totalPages}
                  </span>
                  <Button variant="outline" size="sm" aria-label="Next page" title="Next page" disabled={currentPage >= totalPages} onClick={() => setPage(currentPage + 1)}>
                    <ChevronRight className="h-4 w-4" aria-hidden />
                  </Button>
                  <Button variant="outline" size="sm" aria-label="Last page" title="Last page" disabled={currentPage >= totalPages} onClick={() => setPage(totalPages)}>
                    <ChevronsRight className="h-4 w-4" aria-hidden />
                  </Button>
                </div>
                <div className="flex flex-col items-end gap-1">
                  <label className="flex items-center gap-1">
                    Go to
                    <input
                      type="number"
                      min={1}
                      max={Math.max(totalPages, 1)}
                      disabled={totalPages <= 1}
                      value={gotoDraft ?? String(currentPage)}
                      onChange={(e) => setGotoDraft(e.target.value)}
                      onBlur={commitGoto}
                      onKeyDown={(e) => e.key === 'Enter' && commitGoto()}
                      className="h-7 w-16 rounded border border-gray-300 px-1 text-center"
                      aria-label="Go to page"
                    />
                  </label>
                  <span>
                    {totalUsers === 0
                      ? '0 users'
                      : `${(currentPage - 1) * PAGE_SIZE + 1}-${Math.min(currentPage * PAGE_SIZE, totalUsers)} of ${totalUsers} users${allLoaded ? '' : ' loaded so far'}`}
                  </span>
                </div>
              </div>
              {overLimitCount > 0 && (
                <p className="mt-1 text-xs text-red-500">
                  {overLimitCount} budget{overLimitCount > 1 ? 's exceed' : ' exceeds'} the remaining project budget.
                  A user's max is their used amount plus the tokens not yet claimed by other users.
                </p>
              )}
              {dirtyItems.invalid > 0 && (
                <p className="mt-1 text-xs text-red-500">
                  Budgets must be numbers of 0 or more. Clear a field to discard its edit.
                </p>
              )}
              </div>
            )}
          </section>
        </div>
      )}
    </Drawer>
  )
}
