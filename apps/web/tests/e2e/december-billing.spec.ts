import { expect, test, type Page } from '@playwright/test'
import { prisma } from '../../lib/prisma'
import { createVendorOtpChallenge } from '../../lib/vendor-otp-lib'

test.afterAll(async () => { await prisma.$disconnect() })

async function acceptTerms(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Terms and privacy' })
  if (await dialog.isVisible()) {
    await dialog.getByLabel(/I agree to the Terms of Service/).check()
    await dialog.getByRole('button', { name: 'Accept and continue' }).click()
    await expect(dialog).toBeHidden()
  }
}

for (const invoiceDollars of [275, 300, 325]) {
  test(`December billing: ${invoiceDollars} final invoice against a 300 approval`, async ({ page, browser }, testInfo) => {
    const owner = await prisma.user.findUniqueOrThrow({ where: { email: 'landlord@example.com' } })
    const property = await prisma.property.create({ data: { ownerId: owner.id, name: 'December Billing ' + invoiceDollars, address: '1 Example Street' } })
    const unit = await prisma.unit.create({ data: { propertyId: property.id, label: '101' } })
    const vendor = await prisma.vendor.create({ data: { orgId: owner.id, name: 'Rehearsal Plumbing', email: `december-billing-${invoiceDollars}@example.test` } })
    const request = await prisma.maintenanceRequest.create({ data: {
      orgId: owner.id, propertyId: property.id, unitId: unit.id, title: 'Final invoice ' + invoiceDollars,
      description: 'The approved repair was completed.', category: 'Plumbing', urgency: 'medium',
      status: 'completed', dispatchStatus: 'completed', reviewState: 'vendor_completed_pending_review',
      assignedVendorId: vendor.id, assignedVendorName: vendor.name, assignedVendorEmail: vendor.email,
    } })
    await prisma.vendorCommercialItem.create({ data: {
      orgId: owner.id, requestId: request.id, vendorId: vendor.id, title: 'Approved repair',
      itemType: 'bid', status: 'approved', amountCents: 30000, paymentTiming: 'on_completion', currency: 'usd',
    } })
    const invoiceCents = invoiceDollars * 100
    const vendorPage = await browser.newPage({ viewport: { width: 390, height: 844 } })
    try {
      const next = `/vendor/requests/${request.id}`
      const otp = await createVendorOtpChallenge(vendor.id, 'returning_login', 'email', { next })
      const query = new URLSearchParams({ challengeId: otp.challengeId, code: otp.code, next })
      await vendorPage.goto(new URL('/vendor/auth/login/magic?' + query, 'http://localhost:3005').toString())
      await acceptTerms(vendorPage)
      const form = vendorPage.locator('#vendor-invoice-item form')
      await form.getByLabel('Submission type').selectOption('bill_to_property_manager')
      await form.getByLabel('Amount (USD)').fill(invoiceDollars.toFixed(2))
      await form.getByRole('button', { name: 'Submit to property manager' }).click()
      await expect.poll(() => prisma.vendorCommercialItem.count({ where: {
        requestId: request.id, itemType: 'bill_to_property_manager', amountCents: invoiceCents,
        status: invoiceDollars > 300 ? 'submitted' : 'approved',
      } })).toBe(1)
    } finally {
      await vendorPage.close()
    }

    await page.goto('/login?role=manager')
    await page.getByLabel('Email').fill('landlord@example.com')
    await page.getByLabel('Password').fill('changeme')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(page).toHaveURL(/\/dashboard$/)
    await acceptTerms(page)
    await page.goto(`/requests/${request.id}`)
    const billing = page.locator('#billing')
    const summary = page.locator('.workOrderStatusPanel')
    const closeOption = page.getByLabel('Decision').locator('option[value="closed"]')
    await expect(closeOption).toHaveCount(0)
    if (invoiceDollars > 300) {
      await expect(summary.getByRole('heading', { name: 'Vendor cost needs review' })).toBeVisible()
      await expect(billing).toContainText('Next money step: approve or decline vendor charge.')
      expect(await prisma.billingDocument.count({ where: { requestId: request.id } })).toBe(0)
      await page.locator('#vendor-approvals').getByRole('button', { name: 'Approve cost', exact: true }).click()
      await expect.poll(() => prisma.billingDocument.count({ where: { requestId: request.id, totalCents: invoiceCents } })).toBe(1)
      await page.reload()
    }
    const amountLabel = (dollars: number) => `USD ${dollars.toFixed(2)}`
    const math = billing.locator('details').filter({ has: page.getByText('Show vendor math', { exact: true }) })
    const mathValue = (label: string) => math.getByText(label, { exact: true }).locator('..')
    await expect(billing).toContainText('Still owed: ' + amountLabel(invoiceDollars))
    await expect(summary).toContainText(amountLabel(invoiceDollars))
    await expect(mathValue('Still open')).toContainText(amountLabel(invoiceDollars))
    await expect(mathValue('Paid')).toContainText(amountLabel(0))
    if (invoiceDollars <= 300) {
      await expect(billing).toContainText('Next money step: create vendor payment record.')
      const creation = billing.locator('details').filter({ has: page.getByText('Create tenant charge or vendor payment record', { exact: true }) })
      await creation.getByLabel('What are you recording?').selectOption('vendor_paid')
      await creation.getByLabel('Total amount', { exact: true }).fill(invoiceDollars.toFixed(2))
      await creation.getByRole('button', { name: 'Create billing document' }).click()
      await expect.poll(() => prisma.billingDocument.count({ where: { requestId: request.id, totalCents: invoiceCents } })).toBe(1)
      await page.reload()
    }
    await expect(billing).toContainText('Next money step: mark payment record paid.')
    await expect(mathValue('Paid')).toContainText(amountLabel(0))
    const row = billing.locator('.billingRowCard')
    await row.getByLabel('Amount paid so far').fill('100.00')
    await row.getByRole('button', { name: 'Save paid amount' }).click()
    await expect.poll(async () => (await prisma.billingDocument.findFirst({ where: { requestId: request.id } }))?.paidCents).toBe(10000)
    await page.reload()
    await expect(closeOption).toHaveCount(0)
    await expect(summary).toContainText(amountLabel(invoiceDollars - 100))
    await expect(mathValue('Still open')).toContainText(amountLabel(invoiceDollars - 100))
    await expect(mathValue('Paid')).toContainText(amountLabel(100))
    if (invoiceDollars === 300) {
      await math.locator('summary').click()
      await math.screenshot({ path: testInfo.outputPath('december-billing-desktop.png') })
      await page.setViewportSize({ width: 390, height: 844 })
      await math.screenshot({ path: testInfo.outputPath('december-billing-mobile.png') })
    }

    await row.getByRole('button', { name: 'Mark this payment record paid' }).click()
    await expect.poll(async () => (await prisma.maintenanceRequest.findUnique({ where: { id: request.id } }))?.status).toBe('closed')
    const payments = await prisma.billingDocument.findMany({
      where: { requestId: request.id, status: { not: 'void' } },
      select: { recipientType: true, totalCents: true, paidCents: true },
    })
    expect(payments).toEqual([{ recipientType: 'vendor', totalCents: invoiceCents, paidCents: invoiceCents }])
  })
}
