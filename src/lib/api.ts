import { LoginRequest, LoginResponse, RefreshTokenRequest, AdoptionSummaryResponse, AdoptionInsightsRequest, AdoptionInsightsResponse, AdoptionTableTooLargeDetail, TokenAllocationResponse, UpdateTokenAllocationRequest, UpdateTokenAllocationResponse, UserAllocationResponse, UpdateBudgetScopeResponse, UserBudgetItem, UpdateUserBudgetsResponse } from '@/types'

const LEGACY_APP_URL = process.env.NEXT_PUBLIC_LEGACY_APP_URL
const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL

export class ApiError extends Error {
  /** Raw `detail` from the error response body, when present. */
  public detail?: unknown
  constructor(public status: number, message: string) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * Raised when `/insights` returns `400` with a `TABLE_TOO_LARGE` detail.
 * Carries the offending `rowCount` so the UI can prompt the user to narrow the
 * selection or pick a coarser granularity.
 */
export class TableTooLargeError extends ApiError {
  constructor(public rowCount: number, message: string) {
    super(400, message)
    this.name = 'TableTooLargeError'
  }
}

/**
 * Raised when the backend rejects a token-allocation request because the user
 * lacks the restricted access required to view or edit it. Callers should
 * redirect the user to `/dashboard`.
 */
export class TokenAllocationForbiddenError extends ApiError {
  constructor(message: string) {
    super(403, message)
    this.name = 'TokenAllocationForbiddenError'
  }
}

/** Backend message returned when the user may not view/edit token allocation. */
const TOKEN_ALLOCATION_FORBIDDEN_DETAIL =
  'You are not authorized to edit adoption dashboard token allocation'

export async function login(credentials: LoginRequest): Promise<LoginResponse> {
  try {
    const response = await fetch(`${LEGACY_APP_URL}/api/authenticate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(credentials),
    })

    if (!response.ok) {
      throw new ApiError(response.status, 'Authentication failed')
    }

    const data = await response.json()
    
    if (!data.status) {
      throw new ApiError(401, 'Invalid credentials')
    }

    // Store tokens in localStorage
    localStorage.setItem('ktoken', data.token)
    localStorage.setItem('krefreshToken', data.refreshToken)

    return data
  } catch (error) {
    if (error instanceof ApiError) {
      throw error
    }
    throw new ApiError(500, 'Network error occurred')
  }
}

export async function refreshToken(): Promise<string> {
  try {
    const refreshToken = localStorage.getItem('krefreshToken')
    
    if (!refreshToken) {
      throw new ApiError(401, 'No refresh token available')
    }

    const response = await fetch(`${LEGACY_APP_URL}/api/generateAccessToken`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ refreshToken }),
    })

    if (!response.ok) {
      throw new ApiError(response.status, 'Token refresh failed')
    }

    const data = await response.json()
    
    // Check if the response contains a valid token
    if (!data.token) {
      throw new ApiError(401, 'Invalid token refresh response')
    }
    
    // Update token in localStorage
    localStorage.setItem('ktoken', data.token)
    
    return data.token
  } catch (error) {
    // Clear tokens if refresh fails
    localStorage.removeItem('ktoken')
    localStorage.removeItem('krefreshToken')
    
    // Reload window to redirect to login on refresh failure
    if (typeof window !== 'undefined') {
      setTimeout(() => {
        window.location.reload()
      }, 100) // Small delay to ensure cleanup completes
    }
    
    if (error instanceof ApiError) {
      throw error
    }
    throw new ApiError(500, 'Token refresh failed')
  }
}

/** Builds a readable message from a backend `detail` (string or object). */
export function describeErrorDetail(detail: unknown): string | null {
  if (typeof detail === 'string') return detail
  if (detail && typeof detail === 'object') {
    const d = detail as { message?: string; errors?: string[]; excess?: number }
    if (Array.isArray(d.errors) && d.errors.length) return d.errors.join('; ')
    if (d.message) {
      return d.excess != null ? `${d.message} (over by ${d.excess})` : d.message
    }
  }
  return null
}
export async function apiRequest<T>(
  url: string,
  options: RequestInit = {}
): Promise<T> {
  const makeRequest = async (useRefreshedToken = false): Promise<Response> => {
    const token = typeof window !== 'undefined' ? localStorage.getItem('ktoken') : null
    
    const config: RequestInit = {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(token && { Authorization: `Bearer ${token}` }),
        ...options.headers,
      },
    }

    return await fetch(url, config)
  }

  try {
    let response = await makeRequest()
    // Clone the response to read the body without consuming the original stream
    const responseClone = response.clone()
    let responseData
    
    try {
      responseData = await responseClone.json()
    } catch (jsonError) {
      // If response is not JSON, proceed with original response
      if (!response.ok) {
        throw new ApiError(response.status, `API request failed: ${response.statusText}`)
      }
      return await response.json()
    }    
    // Check for token expiration error
    if ((responseData.detail || responseData.message) && (String(responseData.detail).includes("Token has expired") || String(responseData.detail).includes("invalid payload - Signature has expired") || String(responseData.message).includes("Token has expired"))) {
      try {
        const newToken = await refreshToken()
        
        // Make the request again with the new token
        response = await makeRequest(true)
        
        // If still unauthorized after refresh, clear tokens and reload window
        if (response.status === 401) {
          if (typeof window !== 'undefined') {
            localStorage.removeItem('ktoken')
            localStorage.removeItem('krefreshToken')
            // Reload the window to redirect to login
            window.location.reload()
          }
          throw new ApiError(401, 'Authentication required - please login again')
        }
      } catch (refreshError) {
        // Clear tokens and reload window on refresh failure
        if (typeof window !== 'undefined') {
          localStorage.removeItem('ktoken')
          localStorage.removeItem('krefreshToken')
          // Reload the window to redirect to login
          window.location.reload()
        }
        
        if (refreshError instanceof ApiError) {
          throw refreshError
        }
        throw new ApiError(401, 'Authentication required - please login again')
      }
    }

    // Authorization failure for token allocation — surface a dedicated error so
    // callers can redirect the user to /dashboard.
    if (
      responseData?.detail &&
      String(responseData.detail).includes(TOKEN_ALLOCATION_FORBIDDEN_DETAIL)
    ) {
      throw new TokenAllocationForbiddenError(String(responseData.detail))
    }

    // Return the new response data
    if (!response.ok) {
      const apiError = new ApiError(response.status, describeErrorDetail(responseData?.detail) ?? `API request failed: ${response.statusText}`)
      apiError.detail = responseData?.detail
      throw apiError
    }
    
    return await response.json()
  } catch (error) {
    if (error instanceof ApiError) {
      throw error
    }
    throw new ApiError(500, 'Network error occurred')
  }
}

// ===== Adoption Dashboard =====

export async function getAdoptionSummary(): Promise<AdoptionSummaryResponse> {
  const url = `${API_BASE_URL}/codegenie/api/adoptionDashboard/summary`
  return apiRequest<AdoptionSummaryResponse>(url)
}

/**
 * Fetches the adoption dashboard insights: summary cards plus the full, capped,
 * granularity-grouped table in one request. There is no pagination — the entire
 * dataset is loaded into the client-side grid, which also feeds the chart.
 *
 * Throws {@link TableTooLargeError} when the backend rejects the request with a
 * `400 TABLE_TOO_LARGE` payload, so callers can surface the row count.
 */
export async function getAdoptionInsights(body: AdoptionInsightsRequest = {}): Promise<AdoptionInsightsResponse> {
  const url = `${API_BASE_URL}/codegenie/api/adoptionDashboard/insights`
  const token = typeof window !== 'undefined' ? localStorage.getItem('ktoken') : null

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  })

  let data: unknown
  try {
    data = await response.json()
  } catch {
    if (!response.ok) {
      throw new ApiError(response.status, `API request failed: ${response.statusText}`)
    }
    throw new ApiError(500, 'Invalid insights response')
  }

  if (response.status === 400) {
    const detail = (data as { detail?: AdoptionTableTooLargeDetail })?.detail
    if (detail && typeof detail === 'object' && detail.code === 'TABLE_TOO_LARGE') {
      throw new TableTooLargeError(detail.rowCount, detail.message)
    }
  }

  if (!response.ok) {
    throw new ApiError(response.status, `API request failed: ${response.statusText}`)
  }

  return data as AdoptionInsightsResponse
}

/**
 * Fetches the list of projects with their CodeGenie token allocation state.
 */
export async function getTokenAllocation(): Promise<TokenAllocationResponse> {
  const url = `${API_BASE_URL}/codegenie/api/adoptionDashboard/token-allocation`
  return apiRequest<TokenAllocationResponse>(url)
}

/**
 * Updates the CodeGenie token allocation for a single project.
 *
 * Both fields are optional, but at least one must be provided. `isCodeGenie`
 * is a one-way enable — the UI never sends `false`.
 */
export async function updateTokenAllocation(
  projectId: string,
  body: UpdateTokenAllocationRequest
): Promise<UpdateTokenAllocationResponse> {
  const url = `${API_BASE_URL}/codegenie/api/adoptionDashboard/token-allocation/${projectId}`
  return apiRequest<UpdateTokenAllocationResponse>(url, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

// ===== User Budget Allocation =====
const USER_ALLOCATION_URL = `${API_BASE_URL}/codegenie/api/adoptionDashboard/user-allocation`
/** Fetches one page (100 users) of a project's users. The server does no search or sort. */
export async function getUserAllocationPage(
  projectId: string,
  page: number
): Promise<UserAllocationResponse> {
  const params = new URLSearchParams({ projectId, page: String(page) })
  return apiRequest<UserAllocationResponse>(`${USER_ALLOCATION_URL}?${params.toString()}`)
}

/** Server page size for user allocation. */
export const USER_ALLOCATION_SERVER_PAGE_SIZE = 100
/** Safety stop so a misbehaving `hasMore` can never loop forever (50 pages = 5k users). */
export const MAX_USER_ALLOCATION_PAGES = 50
/** Raised when a project has more users than the client is willing to load. */
export class UserAllocationTooLargeError extends Error {
  constructor(public maxUsers: number) {
    super(
      `This project has more than ${maxUsers.toLocaleString()} users (${MAX_USER_ALLOCATION_PAGES} pages), which is more than can be loaded here. User budgets cannot be shown or edited for this project.`
    )
    this.name = 'UserAllocationTooLargeError'
  }
}

/**
 * Loads every user by requesting pages in order until `pagination.hasMore` is
 * false. Search, sort and paging are then done on the returned list.
 * `onPage` receives the users loaded so far after each page that has more to
 * follow; returning false stops loading.
 */
export async function getUserAllocation(
  projectId: string,
  onPage?: (partial: Pick<UserAllocationResponse, 'budgetScope' | 'users'>) => boolean
): Promise<Pick<UserAllocationResponse, 'budgetScope' | 'users'>> {
  const users: UserAllocationResponse['users'] = []
  let budgetScope: UserAllocationResponse['budgetScope'] = 'project'
  for (let page = 1; page <= MAX_USER_ALLOCATION_PAGES; page++) {
    const res = await getUserAllocationPage(projectId, page)
    budgetScope = res.budgetScope
    users.push(...(res.users ?? []))
    if (!res.pagination?.hasMore) return { budgetScope, users }
    if (onPage && !onPage({ budgetScope, users: [...users] })) return { budgetScope, users }
  }
  throw new UserAllocationTooLargeError(MAX_USER_ALLOCATION_PAGES * USER_ALLOCATION_SERVER_PAGE_SIZE)
}
/** Switches a project to user-level budgets. Only `user` is accepted (one-way). */
export async function updateBudgetScope(projectId: string): Promise<UpdateBudgetScopeResponse> {
  return apiRequest<UpdateBudgetScopeResponse>(
    `${USER_ALLOCATION_URL}/scope?projectId=${encodeURIComponent(projectId)}`,
    { method: 'POST', body: JSON.stringify({ budgetScope: 'user' }) }
  )
}
/** Server limit per PATCH (MAX_BULK_USER_BUDGET_EDITS). */
const MAX_BULK_USER_BUDGET_EDITS = 5000

/**
 * Sets the budget for one or many users. Valid items apply even if others fail.
 * More than 5000 items are sent as sequential chunks (the server takes a
 * per-project lock, so chunks must not run in parallel) and merged.
 */
export async function updateUserBudgets(
  projectId: string,
  allocations: UserBudgetItem[]
): Promise<UpdateUserBudgetsResponse> {
  const url = `${USER_ALLOCATION_URL}/users?projectId=${encodeURIComponent(projectId)}`
  let merged: UpdateUserBudgetsResponse | null = null
  for (let i = 0; i < allocations.length; i += MAX_BULK_USER_BUDGET_EDITS) {
    const res = await apiRequest<UpdateUserBudgetsResponse>(url, {
      method: 'PATCH',
      body: JSON.stringify({ allocations: allocations.slice(i, i + MAX_BULK_USER_BUDGET_EDITS) }),
    })
    if (!merged) {
      merged = res
    } else {
      merged.results.push(...res.results)
      for (const k of Object.keys(merged.counts) as (keyof typeof merged.counts)[]) {
        merged.counts[k] += res.counts[k]
      }
    }
  }
  if (!merged) throw new Error('No user budgets to update')
  return merged
}
export function logout(): void {
  localStorage.removeItem('ktoken')
  localStorage.removeItem('krefreshToken')
}

export function isAuthenticated(): boolean {
  return !!localStorage.getItem('ktoken')
}

export function getStoredToken(): string | null {
  return localStorage.getItem('ktoken')
}

export function getStoredRefreshToken(): string | null {
  return localStorage.getItem('krefreshToken')
}
