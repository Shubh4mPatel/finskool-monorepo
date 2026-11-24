import 'dotenv/config'
import { Worker } from 'bullmq'
import {
  createBullConnection,
  NOTIFICATIONS_QUEUE_NAME,
  COMMUNITY_POST_JOB,
  WELCOME_EMAIL_JOB,
  SUBSCRIPTION_EXTENDED_EMAIL_JOB,
  SUBSCRIPTION_REDUCED_EMAIL_JOB,
  SERVICE_INVOICE_EMAIL_JOB,
  COMMUNITY_ADDED_EMAIL_JOB,
  WELCOME_KIT_EMAIL_JOB,
  COMMUNITY_ACCESS_REMOVED_EMAIL_JOB,
  COMMUNITY_BLOCKED_EMAIL_JOB,
  COMMUNITY_UNBLOCKED_EMAIL_JOB,
  NEW_MEMBER_REGISTERED_EMAIL_JOB,
  ADMIN_PAYMENT_EMAIL_JOB,
  MEMBER_SUSPENDED_EMAIL_JOB,
  MEMBER_PASSWORD_RESET_EMAIL_JOB,
  MEMBER_REINSTATED_EMAIL_JOB,
  OTP_EMAIL_JOB,
  OTP_WHATSAPP_JOB,
  PASSWORD_RESET_OTP_EMAIL_JOB,
  MOBILE_NEW_LOGIN_EMAIL_JOB,
  PUSH_NOTIFICATION_JOB,
} from './lib/queue.js'
import prisma from './lib/prisma.js'
import { logger } from './shared/logger.js'
import { NotificationsService } from './modules/notifications/notifications.service.js'

const service = new NotificationsService(prisma)
const connection = createBullConnection()

const worker = new Worker(
  NOTIFICATIONS_QUEUE_NAME,
  async job => {
    if (job.name === COMMUNITY_POST_JOB) return service.fanOutCommunityPost(job.data)
    if (job.name === WELCOME_EMAIL_JOB) return service.sendWelcomeEmail(job.data)
    if (job.name === SUBSCRIPTION_EXTENDED_EMAIL_JOB) return service.sendSubscriptionExtendedEmail(job.data)
    if (job.name === SUBSCRIPTION_REDUCED_EMAIL_JOB) return service.sendSubscriptionReducedEmail(job.data)
    if (job.name === SERVICE_INVOICE_EMAIL_JOB) return service.sendServiceInvoiceEmail(job.data)
    if (job.name === COMMUNITY_ADDED_EMAIL_JOB) return service.sendCommunityAddedEmail(job.data)
    if (job.name === WELCOME_KIT_EMAIL_JOB) return service.sendWelcomeKitEmail(job.data)
    if (job.name === COMMUNITY_ACCESS_REMOVED_EMAIL_JOB) return service.sendCommunityAccessRemovedEmail(job.data)
    if (job.name === COMMUNITY_BLOCKED_EMAIL_JOB) return service.sendCommunityBlockedEmail(job.data)
    if (job.name === COMMUNITY_UNBLOCKED_EMAIL_JOB) return service.sendCommunityUnblockedEmail(job.data)
    if (job.name === NEW_MEMBER_REGISTERED_EMAIL_JOB) return service.sendNewMemberRegisteredEmail(job.data)
    if (job.name === ADMIN_PAYMENT_EMAIL_JOB) return service.sendAdminPaymentEmail(job.data)
    if (job.name === MEMBER_SUSPENDED_EMAIL_JOB) return service.sendMemberSuspendedEmail(job.data)
    if (job.name === MEMBER_PASSWORD_RESET_EMAIL_JOB) return service.sendMemberPasswordResetEmail(job.data)
    if (job.name === MEMBER_REINSTATED_EMAIL_JOB) return service.sendMemberReinstatedEmail(job.data)
    if (job.name === OTP_EMAIL_JOB) return service.sendOtpEmail(job.data)
    if (job.name === OTP_WHATSAPP_JOB) return service.sendOtpWhatsapp(job.data, job.attemptsMade + 1 >= (job.opts.attempts ?? 1))
    if (job.name === PASSWORD_RESET_OTP_EMAIL_JOB) return service.sendPasswordResetOtpEmail(job.data)
    if (job.name === MOBILE_NEW_LOGIN_EMAIL_JOB) return service.sendMobileNewLoginEmail(job.data)
    if (job.name === PUSH_NOTIFICATION_JOB) return service.sendPush(job.data, job)
  },
  { connection, concurrency: 5 },
)

// `toEmail` only exists on the single-recipient email job payloads (OTP, welcome, etc.) — the
// fan-out job (COMMUNITY_POST_JOB) addresses many recipients internally and has no one `toEmail` to report here.
worker.on('completed', job =>
  logger.info(
    { jobId: job.id, jobName: job.name, toEmail: job.data?.toEmail },
    'notification job completed',
  ),
)
worker.on('failed', (job, err) =>
  logger.error(
    { jobId: job?.id, jobName: job?.name, toEmail: job?.data?.toEmail, err },
    'notification job failed',
  ),
)

async function shutdown(signal: string) {
  logger.info(`${signal} received — shutting down worker`)
  await worker.close()
  await prisma.$disconnect()
  process.exit(0)
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

logger.info('notifications worker started')
