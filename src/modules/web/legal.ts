/**
 * Privacy policy and terms of use, served as public pages (the app links to them and the store listings
 * need their URLs). This is a starting draft written for Kuwana's actual data flows: have it reviewed by a
 * Zimbabwean lawyer before launch.
 */
import { env } from '../../config/env';

export const LEGAL_UPDATED = '1 December 2026';

const org = () => env.LEGAL_ENTITY_NAME;
const mail = () => `<a href="mailto:${env.SUPPORT_EMAIL}">${env.SUPPORT_EMAIL}</a>`;

export const privacyHtml = () => `
<h1>Privacy Policy</h1>
<p class="muted">Last updated ${LEGAL_UPDATED}</p>
<p>${org()} (“Kuwana”, “we”) runs the Kuwana app: a marketplace where local stores sell to you and nearby drivers deliver, plus food and service listings and an emergency help feature. This policy explains what personal information we collect, why, who we share it with, and your rights under Zimbabwe’s Cyber and Data Protection Act [Chapter 12:07].</p>

<h2>What we collect</h2>
<ul>
  <li><b>Account details:</b> your name, email address, mobile number and password (stored only as a secure hash).</li>
  <li><b>Delivery details:</b> saved addresses, map pins and the delivery instructions you give us.</li>
  <li><b>Location:</b> while you use the app, to show stores that deliver to you and work out delivery fees. Drivers who go online share their location so we can offer them nearby jobs. If you send an SOS alert, your location is sent with it. We don’t track your location in the background.</li>
  <li><b>Orders and payments:</b> what you buy, prices, delivery and collection records. Payments are processed by Paynow and the mobile-money or card provider you choose; we receive a payment reference and status, never your card number or mobile-money PIN.</li>
  <li><b>Stores:</b> business name, contact details, tax number, branch locations and payout account details.</li>
  <li><b>Drivers:</b> identity document, driver’s licence, vehicle details and a selfie for verification, plus your float wallet and earnings history.</li>
  <li><b>Device information:</b> a push-notification token so we can send order updates, and basic error reports when the app crashes.</li>
</ul>

<h2>How we use it</h2>
<ul>
  <li>To create your account, verify your phone number and keep your account secure.</li>
  <li>To take orders, collect payment, arrange delivery and handle returns and refunds.</li>
  <li>To pay stores and drivers, and to keep the financial records the law requires.</li>
  <li>To send you order updates, security codes and service messages. We don’t send marketing without your consent.</li>
  <li>To prevent fraud, for example by limiting cash-on-delivery for accounts with repeated refused deliveries.</li>
  <li>To pass your SOS alert and location to our team so they can help you.</li>
</ul>

<h2>Who we share it with</h2>
<ul>
  <li><b>The store</b> fulfilling your order receives your name, the items and the delivery or collection details.</li>
  <li><b>The driver</b> delivering your order sees your name, phone number and delivery address for that delivery only.</li>
  <li><b>Pickup-point agents</b> see your name and order reference when you collect a parcel.</li>
  <li><b>Service providers</b> who work for us: payment processors (Paynow, card processors), SMS and email providers, cloud hosting and error-reporting services. They may only use your information to provide their service to us.</li>
  <li><b>Authorities</b>, when the law requires it or when needed to protect someone’s life or safety.</li>
</ul>
<p>We don’t sell your personal information.</p>

<h2>How long we keep it</h2>
<p>We keep your account information while your account is open. Order, payment and payout records are kept for as long as tax and financial laws require (generally six years), even after you delete your account, with your name removed. Driver verification documents are deleted when a driver account is deleted.</p>

<h2>Your rights</h2>
<p>You can ask to see the personal information we hold about you, have it corrected, object to how we use it, or have it deleted. You can update most details in the app, and delete your account under <b>Profile → Privacy &amp; Security → Delete account</b> or on our <a href="/account/delete">account deletion page</a>. For anything else, email ${mail()}. If you’re not satisfied with our response, you can complain to the Data Protection Authority (POTRAZ).</p>

<h2>Security</h2>
<p>We use encrypted connections, store passwords as one-way hashes, keep sign-in tokens in your phone’s secure storage, and limit staff access to what each role needs.</p>

<h2>Children</h2>
<p>Kuwana is for people aged 18 and over. We don’t knowingly collect information from children.</p>

<h2>Changes</h2>
<p>If we change this policy in a way that matters, we’ll tell you in the app before the change takes effect.</p>

<h2>Contact</h2>
<p>${org()} · ${mail()}</p>
`;

export const termsHtml = () => `
<h1>Terms of Use</h1>
<p class="muted">Last updated ${LEGAL_UPDATED}</p>
<p>These terms apply when you use the Kuwana app and website, run by ${org()} (“Kuwana”, “we”). By creating an account you agree to them.</p>

<h2>1. What Kuwana is</h2>
<p>Kuwana is a marketplace. Products are sold by independent stores (and by Kuwana Retail where shown); deliveries are made by independent drivers. Each store is responsible for the products it sells, their description and their quality.</p>

<h2>2. Your account</h2>
<ul>
  <li>You must be 18 or older and give accurate details.</li>
  <li>Keep your password and your delivery and collection PINs private. You’re responsible for activity on your account.</li>
  <li>We may suspend accounts that break these terms, commit fraud or repeatedly refuse cash-on-delivery orders.</li>
</ul>

<h2>3. Orders, prices and payment</h2>
<ul>
  <li>Prices are set in US dollars. ZiG amounts use the exchange rate shown at checkout, which is locked for that order.</li>
  <li>An order is confirmed when payment succeeds, or for cash on delivery when you confirm it with the code we send you (and pay any required delivery deposit).</li>
  <li>Delivery fees depend on the distance or zone between the store and you and are shown before you pay. Cash-on-delivery deposits cover the delivery cost and aren’t refundable if you refuse the parcel.</li>
</ul>

<h2>4. Delivery and collection</h2>
<p>Give the driver or pickup-point agent your PIN only when you have your parcel. Handing over the PIN confirms you received it. If a delivery fails because nobody was available or the parcel was refused, the order may be cancelled under our refund rules.</p>

<h2>5. Returns and refunds</h2>
<p>You can ask to return most items within the return period shown in the app. Items marked “final sale” can only be returned if they’re wrong or were damaged in transit. Approved refunds go to your Kuwana wallet or back to your payment method, as shown in the app.</p>

<h2>6. Stores</h2>
<p>Stores must list accurately, keep stock and opening hours up to date, accept or decline orders on time, and pack orders securely. Store earnings are paid out after the escrow period, less the commission shown in the seller portal. We may hold payouts while a dispute is open.</p>

<h2>7. Drivers</h2>
<p>Drivers are independent and must hold a valid licence and keep their documents current. Claiming a job locks part of your float as collateral for the parcel; it’s released when the parcel is delivered or returned. Cash collected on delivery belongs to Kuwana and the store until it is settled.</p>

<h2>8. Emergency help (SOS)</h2>
<p><b>Kuwana’s SOS feature is not a replacement for emergency services.</b> In an emergency, call the police (995), ambulance (994) or fire brigade (993) directly. An SOS alert notifies the Kuwana team, who will try to help, but we can’t guarantee a response time.</p>

<h2>9. What you may not do</h2>
<p>Don’t use Kuwana for anything illegal, sell prohibited or counterfeit goods, misuse other people’s information, interfere with the app, or try to get around our fees or security.</p>

<h2>10. Liability</h2>
<p>We work hard to keep Kuwana running, but the app is provided as available. To the extent the law allows, Kuwana isn’t liable for indirect losses, or for a store’s products or a driver’s conduct beyond our refund and dispute process. Nothing in these terms limits rights you have under Zimbabwe’s Consumer Protection Act.</p>

<h2>11. Closing your account</h2>
<p>You can delete your account in the app at any time once your orders, balances and payouts are settled. See our <a href="/legal/privacy">Privacy Policy</a> for what we keep afterwards.</p>

<h2>12. Changes and law</h2>
<p>We may update these terms and will tell you in the app first. These terms are governed by the laws of Zimbabwe.</p>

<h2>Contact</h2>
<p>${org()} · ${mail()}</p>
`;
