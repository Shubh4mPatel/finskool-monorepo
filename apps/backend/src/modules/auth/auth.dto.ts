export interface RegisterDTO {
  fullName: string
  phone: string
  email: string
  password: string
  confirmPassword: string
}

export interface LoginDTO {
  email: string
  password: string
}

export interface PublicUserDTO {
  id: string
  name: string
  phone: string
  email: string
  role: string
  isSuperAdmin: boolean
  avatarUrl: string | null
  postNotificationsEnabled: boolean
}

export interface UpdateEmailDTO {
  email: string
}

export interface UpdateNameDTO {
  name: string
}

export interface ChangePasswordDTO {
  currentPassword: string
  newPassword: string
}

export interface UpdateNotificationsDTO {
  postNotificationsEnabled: boolean
}

export interface CommunityInfoDTO {
  id: string
  name: string
  slug: string
  description: string | null
  tags: string[]
  coverImageUrl: string | null
  badgeUrl: string | null
  memberCount: number
}

// A community the caller has ever paid for, purchase-history style (unlike
// CommunityInfoDTO, which reflects current access only) — used by
// GET /auth/mobile/me. expiresAt is the latest subscription's validUntil for
// this community, past or future, so a lapsed/unrenewed community still
// appears rather than disappearing from the list.
export interface PaidCommunityDTO {
  id: string
  name: string
  slug: string
  description: string | null
  tags: string[]
  coverImageUrl: string | null
  badgeUrl: string | null
  expiresAt: string
  // The invoice for the member's latest purchase of this community. Null when they never paid for it through the app
  // (an admin added them), so there is no invoice.
  invoice: PaidCommunityInvoiceDTO | null
}

export interface PaidCommunityInvoiceDTO {
  id: string
  number: string
  issuedAt: string
  /** The total paid, GST included. */
  amount: number
  currency: string
  /** A signed link to the PDF that works for about 5 minutes. Null if the file could not be prepared just now. */
  downloadUrl: string | null
  /**
   * The endpoint to call, as it is, for a fresh PDF link (`{ url, fileName }`). Same form as `invoice.downloadPath`
   * in GET /mobile/transactions, and always present, so it works when `downloadUrl` is null or has expired.
   */
  downloadPath: string
  /** The name to save the PDF under. */
  fileName: string
}

export interface MobileProfileDTO {
  user: {
    avatarUrl: string | null
    email: string
    phone: string
    postNotificationsEnabled: boolean
    // KYC details are submitted once via POST /auth/mobile/me/kyc. The PAN
    // itself is never returned — only whether one has been submitted.
    panSubmitted: boolean
    dateOfBirth: string | null // YYYY-MM-DD
    // Google / Apple logins linked to this account, e.g. ["google"].
    linkedProviders: string[]
  }
  communities: PaidCommunityDTO[]
}

// Returned in response body — tokens are in httpOnly cookies, not here
export interface AuthResponseDTO {
  user: PublicUserDTO
  communities: CommunityInfoDTO[]
}

// Internal only — used between service and controller to pass tokens for cookie-setting
export interface AuthTokensInternal {
  accessToken: string
  refreshToken: string
  user: PublicUserDTO
  communities: CommunityInfoDTO[]
}
