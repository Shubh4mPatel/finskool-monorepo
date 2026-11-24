import { assertNotBlocked, findCommunityBlock } from '../../lib/community-block.js'
import type { PrismaClient, Prisma } from '../../generated/prisma/client.js'
import { queuePushFor } from '../../lib/push.js'
import { getCommunityAdminIds } from '../../lib/community-access.js'
import { notifyAdminsOfPayment, rupeesLabel } from '../../lib/admin-payment-notify.js'
import { env } from '../../config/env.js'
import { getRazorpayClient, verifyPaymentSignature } from '../../lib/razorpay.js'
import { recomputeActiveSubCount } from '../../lib/community-stats.js'
import { SubscriptionSource } from '../../lib/subscription-source.js'
import { formatEmailDate } from '../../lib/email-templates.js'
import {
  notificationsQueue,
  COMMUNITY_ADDED_EMAIL_JOB,
  SUBSCRIPTION_EXTENDED_EMAIL_JOB,
  NOTIFICATIONS_PUBSUB_CHANNEL,
} from '../../lib/queue.js'
import type { LiveNotificationEvent } from '../../lib/queue.js'
import redis from '../../lib/redis.js'
import { AppError, BadRequestError, NotFoundError, ConflictError } from '../../shared/errors/index.js'
import { logger } from '../../shared/logger.js'
import { subscriptionRouting, routingData, RoutingModule } from '../../lib/notification-routing.js'
import { issuePlanReceipt, renderReceiptInBackground } from '../../lib/plan-receipt.js'
import { loadGstRules, planListItem, priceWithGst } from '../../lib/plan-gst.js'
import { paiseToDecimal } from '../services/services.billing.js'
import { NotificationType } from '../notifications/notifications.dto.js'
import type {
  PlanListItemDTO,
  CreatePlanOrderResultDTO,
  VerifyPlanPaymentDTO,
  VerifyPlanPaymentResultDTO,
} from './payments.dto.js'

function startOfToday(): Date {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  return today
}

// JS Date rolls Jan 31 + 1 month into Mar 3 (Feb has no 31st) — clamp back
// to the last day of the intended month instead of overflowing forward.
function addMonths(base: Date, months: number): Date {
  const result = new Date(base)
  const targetMonth = result.getMonth() + months
  result.setMonth(targetMonth)
  if (result.getMonth() !== (((targetMonth % 12) + 12) % 12)) {
    result.setDate(0)
  }
  return result
}

export class PaymentsService {
  constructor(private readonly db: PrismaClient) {}

  async listPlans(communityId: string): Promise<PlanListItemDTO[]> {
    const community = await this.db.community.findUnique({ where: { id: communityId } })
    if (!community || community.deletedAt) throw new NotFoundError('Community not found')
    if (community.isFree) return [] // the free community never has purchasable plans

    const plans = await this.db.plan.findMany({
      where: { communityId, isActive: true },
      orderBy: { durationMonths: 'asc' },
      select: { id: true, name: true, durationMonths: true, price: true },
    })
    const rules = await loadGstRules(this.db)
    return plans.map(p => planListItem(p, rules))
  }

  async createOrder(userId: string, communityId: string, planId: string): Promise<CreatePlanOrderResultDTO> {
    const community = await this.db.community.findUnique({ where: { id: communityId } })
    if (!community || community.deletedAt) throw new NotFoundError('Community not found')
    if (community.isFree) throw new BadRequestError('The free community has no purchasable plans')
    // A member an admin blocked from this community can't buy their way back in; they have to be unblocked first.
    await assertNotBlocked(this.db, userId, communityId, 'member')

    const plan = await this.db.plan.findUnique({ where: { id: planId } })
    if (!plan || !plan.isActive || plan.communityId !== communityId) {
      throw new NotFoundError('Plan not found')
    }

    // The plan's price is before GST; GST is added on top, so Razorpay charges the total.
    const pricing = priceWithGst(plan.price, await loadGstRules(this.db))
    const amountPaise = pricing.totalPaise
    // Razorpay rejects orders below ₹1 — a mispriced plan (e.g. an admin typo)
    // would otherwise surface as an opaque 500 from the orders.create() call below.
    if (amountPaise < 100) {
      throw new BadRequestError('This plan is priced below the minimum payable amount')
    }

    if (!env.razorpay.keyId || !env.razorpay.keySecret) {
      logger.error('payments.createOrder: RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set on the server')
      throw new AppError(503, 'Payments are not available right now', 'PAYMENTS_NOT_CONFIGURED')
    }

    const keyMode = env.razorpay.keyId.startsWith('rzp_live_') ? 'live' : env.razorpay.keyId.startsWith('rzp_test_') ? 'test' : 'unrecognised'
    logger.info({ userId, communityId, planId, amountPaise, gstPaise: pricing.gstPaise, keyMode }, 'payments.createOrder: asking Razorpay for an order')
    let order: { id: string }
    try {
      order = await getRazorpayClient().orders.create({
        amount: amountPaise,
        currency: 'INR',
        receipt: `plan_${plan.id.slice(0, 8)}_${Date.now()}`,
        notes: { userId, communityId, planId },
      })
    } catch (err) {
      // The Razorpay SDK rejects with a plain object ({ statusCode, error: { code, description } }), not an
      // Error, so without this a rejected key, a network problem or a bad amount all surface as a bare 500.
      const e = err as { statusCode?: number; error?: { code?: string; description?: string; reason?: string }; message?: string }
      logger.error(
        { userId, communityId, planId, amountPaise, keyMode, statusCode: e.statusCode, razorpayCode: e.error?.code, reason: e.error?.reason, description: e.error?.description ?? e.message },
        'payments.createOrder: Razorpay could not create the order',
      )
      throw new AppError(502, 'Could not start the payment. Please try again.', 'PAYMENT_GATEWAY_ERROR')
    }

    await this.db.planOrder.create({
      data: {
        userId,
        communityId,
        planId,
        razorpayOrderId: order.id,
        amount: paiseToDecimal(pricing.totalPaise),
        // The split is remembered as it was charged: the plan's price and the rate can change before it is paid.
        ...(pricing.gstApplies
          ? { baseAmount: paiseToDecimal(pricing.basePaise), gstAmount: paiseToDecimal(pricing.gstPaise), gstRatePercent: pricing.ratePercent.toFixed(2) }
          : {}),
        currency: 'INR',
        status: 'created',
      },
    })

    logger.info({ userId, communityId, planId, razorpayOrderId: order.id }, 'payments.createOrder: created')

    return {
      orderId: order.id,
      amount: amountPaise,
      currency: 'INR',
      keyId: env.razorpay.keyId,
      planId,
      communityId,
      baseAmount: pricing.basePaise,
      gstAmount: pricing.gstPaise,
      gstRatePercent: pricing.ratePercent,
    }
  }

  /**
   * The client's "I paid" call. The signature proves Razorpay really captured this payment for this order; a
   * bad one is rejected and leaves the order untouched — marking it failed would turn away the member's later,
   * valid call (only Razorpay's own payment.failed event says a payment failed).
   */
  async verifyPayment(userId: string, data: VerifyPlanPaymentDTO): Promise<VerifyPlanPaymentResultDTO> {
    const order = await this.db.planOrder.findUnique({ where: { razorpayOrderId: data.razorpayOrderId } })
    if (!order || order.userId !== userId) throw new NotFoundError('Order not found')

    if (!verifyPaymentSignature(data.razorpayOrderId, data.razorpayPaymentId, data.razorpaySignature)) {
      logger.error({ userId, orderId: order.id }, 'payments.verifyPayment: signature mismatch')
      throw new BadRequestError('Payment verification failed', 'PAYMENT_SIGNATURE_INVALID')
    }

    return this.settlePlanOrder(order.id, data.razorpayPaymentId)
  }

  /**
   * Grants the plan for a paid order. Shared by the client's verify call and Razorpay's webhook, which can
   * arrive in either order or both: the first one grants, the other finds the order paid with the same payment
   * and just returns the same result.
   */
  async settlePlanOrder(planOrderId: string, razorpayPaymentId: string): Promise<VerifyPlanPaymentResultDTO> {
    const order = await this.db.planOrder.findUnique({ where: { id: planOrderId } })
    if (!order) throw new NotFoundError('Order not found')
    if (order.status === 'paid') return this.resultOfPaidOrder(order, razorpayPaymentId)
    const userId = order.userId

    const [plan, community, user] = await Promise.all([
      this.db.plan.findUnique({ where: { id: order.planId } }),
      this.db.community.findUnique({ where: { id: order.communityId }, select: { name: true } }),
      this.db.user.findUnique({ where: { id: userId }, select: { name: true, email: true } }),
    ])
    if (!plan || !community || !user) throw new NotFoundError('Plan, community, or user no longer exists')

    // Paid, but an admin blocked the member in the meantime. Granting would hand back the access the block removed, so
    // nothing is granted and the order is left unsettled; the payment id is logged so it can be refunded from Razorpay.
    if (await findCommunityBlock(this.db, userId, order.communityId)) {
      logger.error(
        { userId, planOrderId: order.id, communityId: order.communityId, razorpayPaymentId },
        'payments.settlePlanOrder: payment received for a community the member is blocked from — not granted, needs a refund or an unblock',
      )
      // Left for an admin to refund or sort out: the Transactions screen lists it as flagged.
      await this.db.planOrder.updateMany({
        where: { id: order.id, status: { in: ['created', 'failed'] } },
        data: { status: 'flagged', flagReason: 'member_blocked', razorpayPaymentId },
      })
      await assertNotBlocked(this.db, userId, order.communityId, 'member')
    }

    const now = new Date()
    const today = startOfToday()

    const granted = await this.db.$transaction(async tx => {
      // Atomic claim: the `status: 'created'` guard makes this a compare-and-
      // swap on the row. Two concurrent verify calls for the same order (a
      // client retry racing itself, say) both pass the pre-transaction checks
      // above, but Postgres serializes the two UPDATEs on this row — the
      // loser's WHERE no longer matches (status is already 'paid' by the time
      // its UPDATE runs) so it affects 0 rows and we bail instead of granting
      // a second subscription for the same payment.
      const claimed = await tx.planOrder.updateMany({
        // 'failed' too: orders marked failed by an earlier version on a bad signature are still payable. 'flagged': the
        // member was unblocked (or paid the right amount) after a payment was set aside.
        where: { id: order.id, status: { in: ['created', 'failed', 'flagged'] } },
        data: { status: 'paid', razorpayPaymentId, flagReason: null },
      })
      if (claimed.count === 0) {
        // Lost the race to the other path (verify vs webhook) — fall through to its result below.
        return null
      }

      // Same distinction extendSubscription/updateMember's newCommunity branch draw:
      // no current active row -> brand-new grant, base date = today. An active row
      // whose validUntil hasn't passed yet -> renewal, base date = that validUntil
      // (buying early doesn't cost the remaining days). An active row that's already
      // past validUntil (sweep hasn't caught it yet) is treated like a fresh grant.
      const current = await tx.subscription.findFirst({
        where: { userId, communityId: order.communityId, isActive: true },
      })
      const isNewGrant = !current
      // A free-community row has no date; plans are never sold for it, so a null here just means a fresh grant.
      const base = current?.validUntil && current.validUntil >= today ? current.validUntil : today
      const validUntil = addMonths(base, plan.durationMonths)

      if (current) {
        await tx.subscription.update({ where: { id: current.id }, data: { isActive: false } })
      }

      const subscription = await tx.subscription.create({
        data: {
          userId,
          communityId: order.communityId,
          planId: plan.id,
          // order.amount, not plan.price — the plan's price can change between
          // order creation and this verify call, but order.amount is a snapshot
          // of what Razorpay actually charged (see createOrder). Recording the
          // live plan.price here would silently misstate what the member paid.
          payment: order.amount,
          paidOn: now,
          validUntil,
          isActive: true,
          source: SubscriptionSource.Self,
        },
      })

      await tx.planOrder.update({
        where: { id: order.id },
        data: { subscriptionId: subscription.id },
      })

      // Only a brand-new grant actually moves the count — a renewal deactivates
      // the old row and activates a new one for the same member, a wash. This
      // recompute-from-scratch call is correct (and safe) either way.
      await recomputeActiveSubCount(tx, order.communityId)

      await tx.notification.create({
        data: {
          communityId: order.communityId,
          userId,
          type: isNewGrant ? NotificationType.CommunityAdded : NotificationType.SubscriptionExtended,
          sourceId: subscription.id,
          pushPending: true,
          title: isNewGrant ? `You've been added to ${community.name}` : 'Access extended',
          message: `You're active until ${formatEmailDate(validUntil)}.`,
          data: subscriptionRouting(order.communityId, isNewGrant ? 'community-added' : 'extended'),
        },
      })

      return { subscription: { ...subscription, validUntil }, isNewGrant, period: { start: base, end: validUntil } }
    })
    if (!granted) {
      const fresh = await this.db.planOrder.findUniqueOrThrow({ where: { id: order.id } })
      return this.resultOfPaidOrder(fresh, razorpayPaymentId)
    }
    const { subscription, isNewGrant, period } = granted

    // The receipt (PDF in the invoices bucket, attached to the email below). A failure here must not undo the
    // payment or lose the email, which just goes without the attachment.
    let receiptId: string | undefined
    try {
      receiptId = (await issuePlanReceipt(this.db, order.id, period)).id
      renderReceiptInBackground(this.db, receiptId)
    } catch (err) {
      logger.error({ err, planOrderId: order.id }, 'payments.settlePlanOrder: failed to issue receipt')
    }

    if (user.email) {
      try {
        if (isNewGrant) {
          await notificationsQueue.add(
            COMMUNITY_ADDED_EMAIL_JOB,
            {
              toEmail: user.email,
              name: user.name,
              communityId: order.communityId,
              communityName: community.name,
              validTill: subscription.validUntil.toISOString(),
              ...(receiptId ? { receiptId } : {}),
            },
            { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
          )
        } else {
          await notificationsQueue.add(
            SUBSCRIPTION_EXTENDED_EMAIL_JOB,
            {
              toEmail: user.email,
              name: user.name,
              communityName: community.name,
              validTill: subscription.validUntil.toISOString(),
              amount: Number(subscription.payment),
              paidOn: (subscription.paidOn ?? now).toISOString(),
              ...(receiptId ? { receiptId } : {}),
            },
            { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
          )
        }
      } catch (err) {
        logger.error({ err, subscriptionId: subscription.id }, 'payments.settlePlanOrder: failed to enqueue email job')
      }
    }

    try {
      await redis.publish(
        NOTIFICATIONS_PUBSUB_CHANNEL,
        JSON.stringify({
          userId,
          type: isNewGrant ? NotificationType.CommunityAdded : NotificationType.SubscriptionExtended,
          communityId: order.communityId,
          message: `You're active until ${formatEmailDate(subscription.validUntil)}.`,
          sourceId: subscription.id,
        } satisfies LiveNotificationEvent),
      )
    } catch (err) {
      logger.error({ err, subscriptionId: subscription.id }, 'payments.settlePlanOrder: failed to publish live notification')
    }

    await queuePushFor(this.db, { userId, type: isNewGrant ? NotificationType.CommunityAdded : NotificationType.SubscriptionExtended, sourceId: subscription.id }, {
      userIds: [userId],
      title: isNewGrant ? `You've been added to ${community.name}` : 'Access extended',
      body: `You're active until ${formatEmailDate(subscription.validUntil)}.`,
      data: subscriptionRouting(order.communityId, isNewGrant ? 'community-added' : 'extended'),
    })

    await this.tellAdmins({
      userId,
      memberName: user.name,
      communityId: order.communityId,
      communityName: community.name,
      planName: plan.name,
      isNewGrant,
      subscriptionId: subscription.id,
      amount: subscription.payment,
      paidOn: now,
    })

    logger.info(
      { userId, subscriptionId: subscription.id, communityId: order.communityId, isNewGrant },
      'payments.settlePlanOrder: success',
    )

    return {
      subscriptionId: subscription.id,
      communityId: order.communityId,
      planId: plan.id,
      payment: Number(subscription.payment),
      validUntil: subscription.validUntil.toISOString().split('T')[0]!,
      isActive: subscription.isActive,
    }
  }

  /**
   * Tells the admins who manage the community (every super admin, and each admin granted that community) that a
   * member bought or renewed a plan: an inbox row and live event, and an email. Never throws: the member has
   * paid and been granted access, and a failure here must not turn that into an error.
   */
  private async tellAdmins(p: {
    userId: string
    memberName: string
    communityId: string
    communityName: string
    planName: string
    isNewGrant: boolean
    subscriptionId: string
    amount: Prisma.Decimal
    paidOn: Date
  }): Promise<void> {
    try {
      const adminIds = await getCommunityAdminIds(this.db, p.communityId)
      const amount = rupeesLabel(p.amount)
      await notifyAdminsOfPayment(
        {
          db: this.db,
          adminIds,
          type: NotificationType.AdminSubscriptionPaid,
          sourceId: p.subscriptionId,
          communityId: p.communityId,
          title: p.isNewGrant ? 'New subscription' : 'Subscription renewed',
          message: `${p.memberName} ${p.isNewGrant ? 'bought' : 'renewed'} ${p.planName} in ${p.communityName} for ${amount}.`,
          data: routingData({ module: RoutingModule.Member, id: p.userId, communityId: p.communityId, event: 'paid' }),
        },
        {
          kind: 'paid',
          memberName: p.memberName,
          item: `${p.communityName} · ${p.planName}${p.isNewGrant ? '' : ' (renewal)'}`,
          amount,
          paidOn: p.paidOn.toISOString(),
          path: `/admin/members/${p.userId}`,
        },
      )
    } catch (err) {
      logger.error({ err, subscriptionId: p.subscriptionId }, 'payments.settlePlanOrder: failed to notify admins')
    }
  }

  /**
   * An order that is already paid answers the same call again with the same result — but only for the payment
   * that paid it. This is what lets the client's verify and the webhook race without either seeing an error.
   */
  private async resultOfPaidOrder(
    order: { id: string; communityId: string; planId: string; razorpayPaymentId: string | null; subscriptionId: string | null },
    razorpayPaymentId: string,
  ): Promise<VerifyPlanPaymentResultDTO> {
    if (order.razorpayPaymentId !== razorpayPaymentId || !order.subscriptionId) {
      throw new ConflictError('This order has already been processed', 'ORDER_ALREADY_PAID')
    }
    const subscription = await this.db.subscription.findUnique({ where: { id: order.subscriptionId } })
    if (!subscription?.validUntil) throw new NotFoundError('Subscription no longer exists')
    return {
      subscriptionId: subscription.id,
      communityId: order.communityId,
      planId: order.planId,
      payment: Number(subscription.payment),
      validUntil: subscription.validUntil.toISOString().split('T')[0]!,
      isActive: subscription.isActive,
    }
  }
}
