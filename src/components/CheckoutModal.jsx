import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X, CheckCircle, ShieldCheck, Truck, CreditCard, Lock, ArrowLeft, ArrowRight, Sparkles, ShoppingBag, AlertCircle } from 'lucide-react';
import ProductVisual from './ProductVisual';
import { useAuth } from '../context/AuthContext';
import { doc, setDoc, serverTimestamp } from 'firebase/firestore';
import { db } from '../firebase';

const PAYMENT_API_URL = (import.meta.env.VITE_PAYMENT_API_URL || '').replace(/\/$/, '');
const TURNSTILE_SITE_KEY = import.meta.env.VITE_CF_TURNSTILE_SITE_KEY;
const RAZORPAY_KEY_ID = import.meta.env.VITE_RAZORPAY_KEY_ID || 'rzp_live_U2sHbcQLesxTcM';

const loadRazorpayCheckout = () => new Promise((resolve, reject) => {
  if (window.Razorpay) return resolve();
  const existingScript = document.querySelector('script[data-razorpay-checkout]');
  if (existingScript) {
    existingScript.addEventListener('load', resolve, { once: true });
    existingScript.addEventListener('error', () => reject(new Error('Could not load the secure payment window.')), { once: true });
    return;
  }
  const script = document.createElement('script');
  script.src = 'https://checkout.razorpay.com/v1/checkout.js';
  script.async = true;
  script.dataset.razorpayCheckout = 'true';
  script.onload = resolve;
  script.onerror = () => reject(new Error('Could not load the secure payment window.'));
  document.body.appendChild(script);
});

const loadTurnstile = () => new Promise((resolve, reject) => {
  if (window.turnstile) return resolve();
  const existingScript = document.querySelector('script[data-cloudflare-turnstile]');
  if (existingScript) {
    existingScript.addEventListener('load', resolve, { once: true });
    existingScript.addEventListener('error', () => reject(new Error('Could not load the security check.')), { once: true });
    return;
  }
  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  script.async = true;
  script.defer = true;
  script.dataset.cloudflareTurnstile = 'true';
  script.onload = resolve;
  script.onerror = () => reject(new Error('Could not load the security check.'));
  document.head.appendChild(script);
});

export default function CheckoutModal({ isOpen, onClose, cartItems, checkoutData, onOrderCompleted, paymentGatewayConfigured, testOrdersEnabled }) {
  const { currentUser } = useAuth();
  const [step, setStep] = useState(1); // 1: Address, 2: Shipping & Payment, 3: Success
  const [formData, setFormData] = useState({
    fullName: '',
    phone: '',
    email: '',
    address: '',
    city: '',
    state: '',
    pincode: '',
    paymentMethod: 'online', // Exclusive Online Payment via Razorpay
  });
  const [formErrors, setFormErrors] = useState({});
  const [touched, setTouched] = useState({});
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [orderId, setOrderId] = useState('');
  const [orderPaymentId, setOrderPaymentId] = useState('');
  const [orderIsTest, setOrderIsTest] = useState(false);
  const [orderSyncStatus, setOrderSyncStatus] = useState('unknown');
  const [placedDateTime, setPlacedDateTime] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [checkoutError, setCheckoutError] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const turnstileContainerRef = useRef(null);
  const turnstileWidgetIdRef = useRef(null);
  const processingTimeoutRef = useRef(null);

  useEffect(() => {
    if (!isOpen || step !== 2 || !paymentGatewayConfigured || !TURNSTILE_SITE_KEY) return undefined;
    let cancelled = false;
    loadTurnstile().then(() => {
      if (cancelled || !turnstileContainerRef.current || !window.turnstile) return;
      turnstileWidgetIdRef.current = window.turnstile.render(turnstileContainerRef.current, {
        sitekey: TURNSTILE_SITE_KEY,
        action: 'checkout',
        callback: (token) => setTurnstileToken(token),
        'expired-callback': () => setTurnstileToken(''),
        'error-callback': () => setTurnstileToken('')
      });
    }).catch((error) => {
      if (!cancelled) setCheckoutError(error.message || 'Could not load the security check.');
    });
    return () => {
      cancelled = true;
      if (turnstileWidgetIdRef.current !== null && window.turnstile) {
        window.turnstile.remove(turnstileWidgetIdRef.current);
        turnstileWidgetIdRef.current = null;
      }
      setTurnstileToken('');
    };
  }, [isOpen, step, paymentGatewayConfigured]);

  // Reset state & auto-fill from currentUser when modal is opened
  useEffect(() => {
    if (isOpen) {
      setStep(1);
      setIsProcessing(false);
      setSubmitAttempted(false);
      setFormErrors({});
      setTouched({});
      setCheckoutError('');
      setTurnstileToken('');
      setOrderIsTest(false);
      setOrderPaymentId('');
      setOrderSyncStatus('unknown');
      if (processingTimeoutRef.current) {
        clearTimeout(processingTimeoutRef.current);
        processingTimeoutRef.current = null;
      }
      if (currentUser) {
        setFormData(prev => ({
          ...prev,
          fullName: prev.fullName || currentUser.displayName || '',
          email: prev.email || currentUser.email || ''
        }));
      }
    }
  }, [isOpen, currentUser]);

  // Cleanup timeout on unmount
  useEffect(() => {
    return () => {
      if (processingTimeoutRef.current) {
        clearTimeout(processingTimeoutRef.current);
      }
    };
  }, []);

  const subtotal = checkoutData?.subtotal ?? cartItems.reduce((acc, i) => acc + i.product.price * i.quantity, 0);
  const discountAmount = checkoutData?.discountAmount ?? 0;
  const isOnlyTestProduct = cartItems.length > 0 && cartItems.every((item) => item.product.id === 'not-for-sale');
  const shippingCost = checkoutData?.shippingCost ?? ((isOnlyTestProduct || subtotal >= 499) ? 0 : 70);
  const finalTotal = checkoutData?.finalTotal ?? (subtotal - discountAmount + shippingCost);

  // Field validation rules
  const validate = (values) => {
    const errs = {};
    if (!values.fullName || !values.fullName.trim()) {
      errs.fullName = 'Full Name is mandatory';
    } else if (values.fullName.trim().length < 2) {
      errs.fullName = 'Please enter your complete name';
    }

    const cleanPhone = (values.phone || '').replace(/[\s-]/g, '');
    if (!cleanPhone.trim()) {
      errs.phone = 'Phone number is mandatory for tracking & delivery updates';
    } else if (cleanPhone.length < 10) {
      errs.phone = 'Please enter a valid 10-digit mobile number';
    }

    if (!values.email || !values.email.trim()) {
      errs.email = 'Email Address is mandatory for order confirmation & invoice';
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email.trim())) {
      errs.email = 'Please enter a valid email address';
    }

    if (!values.address || !values.address.trim()) {
      errs.address = 'Complete street address is mandatory for dispatch';
    } else if (values.address.trim().length < 5) {
      errs.address = 'Please enter flat/house no., street & landmark';
    }

    if (!values.city || !values.city.trim()) {
      errs.city = 'City / Town is mandatory';
    }

    const cleanPin = (values.pincode || '').trim();
    if (!cleanPin) {
      errs.pincode = 'PIN Code is mandatory';
    } else if (!/^\d{6}$/.test(cleanPin)) {
      errs.pincode = 'PIN Code must be a 6-digit number';
    }

    return errs;
  };

  const handleChange = (e) => {
    const { name, value } = e.target;
    const updated = { ...formData, [name]: value };
    setFormData(updated);
    if (submitAttempted || touched[name]) {
      setFormErrors(validate(updated));
    }
  };

  const handleBlur = (e) => {
    const { name } = e.target;
    setTouched(prev => ({ ...prev, [name]: true }));
    setFormErrors(validate(formData));
  };

  const finalizeOrder = async (generatedId, dateStr, timeStr, {
    paymentId = null,
    testOrder = false,
    serverConfirmed = false,
    verifiedOrder = null
  } = {}) => {
    try {
      if (testOrder && !testOrdersEnabled) {
        throw new Error('Test orders are only available in local development.');
      }
      if (!testOrder && !paymentId) {
        throw new Error('Payment confirmation is required before placing an order.');
      }
      const nowIso = new Date().toISOString();
      const normalizedEmail = (verifiedOrder?.customerEmail || formData.email.trim()).toLowerCase();
      const orderData = {
        ...verifiedOrder,
        orderId: verifiedOrder?.orderId || generatedId,
        customerName: verifiedOrder?.customerName || formData.fullName.trim(),
        customerEmail: normalizedEmail,
        customerPhone: verifiedOrder?.customerPhone || formData.phone.trim(),
        shippingAddress: verifiedOrder?.shippingAddress || `${formData.address.trim()}, ${formData.city.trim()} - ${formData.pincode.trim()}`,
        addressDetails: {
          street: formData.address.trim(),
          city: formData.city.trim(),
          state: formData.state.trim(),
          pincode: formData.pincode.trim()
        },
        date: verifiedOrder?.date || dateStr,
        time: verifiedOrder?.time || timeStr,
        dateTime: verifiedOrder?.dateTime || `${dateStr} • ${timeStr}`,
        total: Number(verifiedOrder?.total ?? finalTotal),
        subtotal: Number(verifiedOrder?.subtotal ?? subtotal),
        discountAmount: Number(verifiedOrder?.discountAmount ?? discountAmount),
        shippingCost: Number(verifiedOrder?.shippingCost ?? shippingCost),
        paymentMethod: testOrder ? 'Test Order (No Payment)' : 'Razorpay',
        paymentStatus: testOrder ? 'Test' : (serverConfirmed ? 'Paid' : 'Pending'),
        paymentId: paymentId || verifiedOrder?.paymentId || null,
        isTestOrder: testOrder,
        status: verifiedOrder?.status || 'Ordered',
        userId: currentUser?.uid || null,
        createdAt: nowIso,
        items: verifiedOrder?.items || cartItems.map(item => ({
          id: item.product.id,
          name: item.product.name,
          quantity: item.quantity,
          price: Number(item.product.price),
          volume: item.product.volume || item.product.strength || ''
        }))
      };

      // 1. Persist order to Cloud Firestore (serverConfirmed orders are already persisted by the Worker).
      if (!serverConfirmed) {
        if (!db) {
          throw new Error(
            paymentId
              ? `Cloud order database is unavailable (Payment ID: ${paymentId}). Please contact support before retrying payment.`
              : 'Cloud order database is unavailable. Please try again.'
          );
        }
        try {
          const firestoreWrite = setDoc(doc(db, 'orders', generatedId), {
            ...orderData,
            createdAt: serverTimestamp()
          });
          await Promise.race([
            firestoreWrite,
            new Promise((_, reject) => setTimeout(() => reject(new Error('Cloud order sync timed out. Please check your connection.')), 15000))
          ]);
        } catch (cloudErr) {
          console.error('Cloud Firestore order write failed:', cloudErr);
          const refNote = paymentId ? ` (Payment ID: ${paymentId})` : '';
          throw new Error(`Could not save your order to Cloud Firestore${refNote}: ${cloudErr.message || 'Permission or network error'}`);
        }
      }

      // 2. Transition to confirmation.
      setOrderId(generatedId);
      setOrderPaymentId(paymentId || verifiedOrder?.paymentId || '');
      setOrderIsTest(testOrder);
      setOrderSyncStatus('cloud');
      setPlacedDateTime(`${dateStr} at ${timeStr}`);
      if (processingTimeoutRef.current) { clearTimeout(processingTimeoutRef.current); processingTimeoutRef.current = null; }
      setIsProcessing(false);
      setStep(3);

      if (onOrderCompleted) onOrderCompleted(orderData.orderId);
    } catch (err) {
      console.error('Failed to finalize order:', err);
      if (processingTimeoutRef.current) { clearTimeout(processingTimeoutRef.current); processingTimeoutRef.current = null; }
      setIsProcessing(false);
      setCheckoutError(err.message || 'Unable to place order. Please try again.');
    }
  };

  const handleNextStep = async (e) => {
    e.preventDefault();
    if (step === 1) {
      setSubmitAttempted(true);
      const errs = validate(formData);
      setFormErrors(errs);
      if (Object.keys(errs).length > 0) {
        return;
      }
      setStep(2);
    } else if (step === 2) {
      // Re-verify step 1 data before processing order
      const errs = validate(formData);
      if (Object.keys(errs).length > 0) {
        setStep(1);
        setSubmitAttempted(true);
        setFormErrors(errs);
        return;
      }

      // Prevent duplicate submissions from repeated clicks
      if (isProcessing) return;

      if (!paymentGatewayConfigured && !testOrdersEnabled) {
        setCheckoutError('Online payment is not set up yet, so your order was not placed. Please try again later.');
        return;
      }

      setIsProcessing(true);
      setCheckoutError('');

      // Safety timeout: if the checkout hangs for 90 seconds, reset the state
      if (processingTimeoutRef.current) clearTimeout(processingTimeoutRef.current);
      processingTimeoutRef.current = setTimeout(() => {
        setIsProcessing(false);
        setCheckoutError('The checkout process took too long. Please try again.');
        processingTimeoutRef.current = null;
      }, 90000);

      const generatedId = `VAGVAT-${Math.floor(100000 + Math.random() * 900000)}`;
      const now = new Date();
      const dateStr = now.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
      const timeStr = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });

      try {
        if (testOrdersEnabled && !paymentGatewayConfigured) {
          await finalizeOrder(generatedId, dateStr, timeStr, { testOrder: true });
          return;
        }

        if (!paymentGatewayConfigured) {
          throw new Error('Online payment is not configured yet. Please configure Razorpay to accept payments.');
        }

        let paymentOrder;

        if (PAYMENT_API_URL) {
          if (TURNSTILE_SITE_KEY && !turnstileToken) {
            throw new Error('Complete the security check before checkout.');
          }
          let createResponse;
          try {
            createResponse = await fetch(`${PAYMENT_API_URL}/checkout/create`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                customer: {
                  fullName: formData.fullName,
                  email: formData.email,
                  phone: formData.phone,
                  street: formData.address,
                  city: formData.city,
                  state: formData.state,
                  pincode: formData.pincode
                },
                items: cartItems.map(item => ({ id: item.product.id, quantity: item.quantity })),
                couponCode: checkoutData?.couponCode || '',
                turnstileToken: turnstileToken || ''
              })
            });
          } finally {
            setTurnstileToken('');
            if (turnstileWidgetIdRef.current !== null && window.turnstile) {
              window.turnstile.reset(turnstileWidgetIdRef.current);
            }
          }
          const createData = await createResponse.json().catch(() => ({}));
          if (!createResponse.ok) throw new Error(createData.error || 'Could not start secure checkout.');
          paymentOrder = createData;
        } else {
          // Direct Razorpay Standard Checkout using configured Key ID
          const activeKeyId = RAZORPAY_KEY_ID;
          if (!activeKeyId) {
            throw new Error('Razorpay Key ID is not configured. Please add VITE_RAZORPAY_KEY_ID to your environment.');
          }
          paymentOrder = {
            keyId: activeKeyId,
            amount: Math.round(finalTotal * 100),
            currency: 'INR',
            internalOrderId: generatedId,
            razorpayOrderId: null
          };
        }

        await loadRazorpayCheckout();
        if (!window.Razorpay) throw new Error('Razorpay payment gateway failed to initialize.');

        const razorpayOptions = {
          key: paymentOrder.keyId,
          amount: paymentOrder.amount,
          currency: paymentOrder.currency || 'INR',
          name: 'Vagvat Ayurveda',
          description: `Order ${paymentOrder.internalOrderId}`,
          image: `${window.location.origin}/images/logo.jpg`,
          prefill: {
            name: formData.fullName,
            email: formData.email,
            contact: formData.phone
          },
          notes: {
            orderReference: paymentOrder.internalOrderId,
            customerAddress: `${formData.address}, ${formData.city} - ${formData.pincode}`
          },
          theme: { color: '#C9A45C' },
          handler: async (response) => {
            try {
              if (PAYMENT_API_URL && paymentOrder.razorpayOrderId) {
                const verifyResponse = await fetch(`${PAYMENT_API_URL}/checkout/verify`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    internalOrderId: paymentOrder.internalOrderId,
                    razorpayOrderId: response.razorpay_order_id,
                    paymentId: response.razorpay_payment_id,
                    signature: response.razorpay_signature
                  })
                });
                const verified = await verifyResponse.json().catch(() => ({}));
                if (!verifyResponse.ok) throw new Error(verified.error || 'Payment confirmation is pending.');
                await finalizeOrder(paymentOrder.internalOrderId, dateStr, timeStr, {
                  paymentId: response.razorpay_payment_id,
                  serverConfirmed: verified.verified === true,
                  verifiedOrder: verified.order
                });
              } else {
                await finalizeOrder(paymentOrder.internalOrderId, dateStr, timeStr, {
                  paymentId: response.razorpay_payment_id,
                  serverConfirmed: false,
                  testOrder: false
                });
              }
            } catch (err) {
              console.error('Payment confirmation error:', err);
              if (processingTimeoutRef.current) { clearTimeout(processingTimeoutRef.current); processingTimeoutRef.current = null; }
              setIsProcessing(false);
              setCheckoutError(err.message || 'Payment confirmation is pending. Contact support before retrying payment.');
            }
          },
          modal: {
            ondismiss: () => {
              if (processingTimeoutRef.current) { clearTimeout(processingTimeoutRef.current); processingTimeoutRef.current = null; }
              setIsProcessing(false);
            }
          }
        };

        if (paymentOrder.razorpayOrderId) {
          razorpayOptions.order_id = paymentOrder.razorpayOrderId;
        }

        const checkout = new window.Razorpay(razorpayOptions);
        checkout.on('payment.failed', (response) => {
          if (processingTimeoutRef.current) { clearTimeout(processingTimeoutRef.current); processingTimeoutRef.current = null; }
          setIsProcessing(false);
          setCheckoutError(response?.error?.description || 'Payment was not completed. Please try again.');
        });
        checkout.open();
      } catch (err) {
        console.error('Order finalization error:', err);
        if (processingTimeoutRef.current) { clearTimeout(processingTimeoutRef.current); processingTimeoutRef.current = null; }
        setIsProcessing(false);
        setCheckoutError(err.message || 'Unable to place order. Please try again.');
      }
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-y-auto">
          {/* Backdrop */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={step === 3 ? onClose : undefined}
            className="fixed inset-0 bg-black/70 backdrop-blur-sm"
          />

          {/* Modal Container */}
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 20 }}
            className="relative w-full max-w-2xl bg-[#F7F0DF] rounded-2xl shadow-2xl overflow-hidden border border-[#C9A45C]/40 text-[#263629] z-10 my-8"
          >
            {/* Header */}
            <div className="bg-[#102C20] text-[#F7F0DF] p-5 border-b border-[#C9A45C]/25 flex items-center justify-between">
              <div className="flex items-center space-x-2">
                <ShieldCheck className="w-5 h-5 text-[#C9A45C]" />
                <h3 className="font-serif text-lg font-bold">
                  {step === 3 ? 'Order Confirmed' : 'Vagvat Ayurveda Secure Checkout'}
                </h3>
              </div>
              <button
                onClick={onClose}
                className="text-[#F7F0DF]/70 hover:text-[#C9A45C] transition-colors p-1"
                aria-label="Close checkout"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Stepper Indicator */}
            {step < 3 && (cartItems.length > 0 || checkoutData) && (
              <div className="bg-[#DCE5D5]/50 px-6 py-3 border-b border-[#C9A45C]/20 flex items-center justify-between text-xs font-medium">
                <div className={`flex items-center space-x-2 ${step >= 1 ? 'text-[#173D2B] font-bold' : 'text-gray-400'}`}>
                  <span className="w-5 h-5 rounded-full bg-[#173D2B] text-white flex items-center justify-center text-[10px]">1</span>
                  <span>Delivery Address</span>
                </div>
                <div className="w-12 h-0.5 bg-gray-300" />
                <div className={`flex items-center space-x-2 ${step >= 2 ? 'text-[#173D2B] font-bold' : 'text-gray-400'}`}>
                  <span className={`w-5 h-5 rounded-full ${step >= 2 ? 'bg-[#173D2B] text-white' : 'bg-gray-300 text-gray-600'} flex items-center justify-center text-[10px]`}>2</span>
                  <span>Payment Method</span>
                </div>
              </div>
            )}

            {/* Empty Cart Notice if opened with 0 items */}
            {step < 3 && cartItems.length === 0 && !checkoutData && (
              <div className="p-10 text-center space-y-4">
                <div className="w-16 h-16 rounded-full bg-[#DCE5D5]/50 flex items-center justify-center text-3xl mx-auto">
                  🌿
                </div>
                <h4 className="font-serif text-xl font-bold text-[#173D2B]">Your cart is currently empty</h4>
                <p className="text-xs text-[#4A5B4D] max-w-sm mx-auto">
                  Please add at least one authentic formulation to your Ayurvedic cart before proceeding to checkout.
                </p>
                <button
                  onClick={onClose}
                  className="px-6 py-2.5 rounded-md bg-[#173D2B] text-[#F7F0DF] text-xs font-semibold uppercase tracking-wider hover:bg-[#102C20] transition-colors cursor-pointer"
                >
                  Explore Store Catalog
                </button>
              </div>
            )}

            {/* Step 1: Address Form */}
            {step === 1 && (cartItems.length > 0 || checkoutData) && (
              <form onSubmit={handleNextStep} noValidate className="p-6 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 pb-1 border-b border-[#C9A45C]/20">
                  <h4 className="font-serif text-base font-bold text-[#173D2B]">
                    1. Shipping & Vaidya Dispatch Information
                  </h4>
                  <span className="text-[11px] font-medium text-[#79583B]">
                    <span className="text-red-500 font-bold">*</span> All fields are mandatory to order
                  </span>
                </div>

                {/* Validation alert banner if submitted with errors */}
                {submitAttempted && Object.keys(formErrors).length > 0 && (
                  <div className="p-3 bg-red-50 border border-red-200 rounded-lg flex items-start space-x-2 text-xs text-red-700 animate-fadeIn">
                    <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                    <span>Please fill in all mandatory fields marked with an asterisk (*) before proceeding to payment.</span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                  {/* Full Name */}
                  <div>
                    <label className="block text-[#4A5B4D] mb-1 font-medium">
                      Full Name <span className="text-red-500 font-bold">*</span>
                    </label>
                    <input
                      type="text"
                      name="fullName"
                      required
                      placeholder="e.g. Ananya Sharma"
                      value={formData.fullName}
                      onChange={handleChange}
                      onBlur={handleBlur}
                      className={`w-full px-3 py-2.5 rounded-md border bg-white focus:outline-none transition-colors ${
                        (submitAttempted || touched.fullName) && formErrors.fullName
                          ? 'border-red-500 ring-1 ring-red-400 focus:border-red-500'
                          : 'border-gray-300 focus:border-[#C9A45C]'
                      }`}
                    />
                    {(submitAttempted || touched.fullName) && formErrors.fullName && (
                      <p className="text-[11px] text-red-600 font-medium mt-1 flex items-center space-x-1">
                        <span>•</span>
                        <span>{formErrors.fullName}</span>
                      </p>
                    )}
                  </div>

                  {/* Phone Number */}
                  <div>
                    <label className="block text-[#4A5B4D] mb-1 font-medium">
                      Phone Number (For Tracking & Vaidya Support) <span className="text-red-500 font-bold">*</span>
                    </label>
                    <input
                      type="tel"
                      name="phone"
                      required
                      placeholder="+91 98765 43210"
                      value={formData.phone}
                      onChange={handleChange}
                      onBlur={handleBlur}
                      className={`w-full px-3 py-2.5 rounded-md border bg-white focus:outline-none transition-colors ${
                        (submitAttempted || touched.phone) && formErrors.phone
                          ? 'border-red-500 ring-1 ring-red-400 focus:border-red-500'
                          : 'border-gray-300 focus:border-[#C9A45C]'
                      }`}
                    />
                    {(submitAttempted || touched.phone) && formErrors.phone && (
                      <p className="text-[11px] text-red-600 font-medium mt-1 flex items-center space-x-1">
                        <span>•</span>
                        <span>{formErrors.phone}</span>
                      </p>
                    )}
                  </div>

                  {/* Email Address - Now strictly mandatory with * and validation */}
                  <div className="sm:col-span-2">
                    <label className="block text-[#4A5B4D] mb-1 font-medium">
                      Email Address (For Order Invoice & Tracking) <span className="text-red-500 font-bold">*</span>
                    </label>
                    <input
                      type="email"
                      name="email"
                      required
                      placeholder="your.email@example.com"
                      value={formData.email}
                      onChange={handleChange}
                      onBlur={handleBlur}
                      className={`w-full px-3 py-2.5 rounded-md border bg-white focus:outline-none transition-colors ${
                        (submitAttempted || touched.email) && formErrors.email
                          ? 'border-red-500 ring-1 ring-red-400 focus:border-red-500'
                          : 'border-gray-300 focus:border-[#C9A45C]'
                      }`}
                    />
                    {(submitAttempted || touched.email) && formErrors.email && (
                      <p className="text-[11px] text-red-600 font-medium mt-1 flex items-center space-x-1">
                        <span>•</span>
                        <span>{formErrors.email}</span>
                      </p>
                    )}
                  </div>

                  {/* Street Address */}
                  <div className="sm:col-span-2">
                    <label className="block text-[#4A5B4D] mb-1 font-medium">
                      Complete Street Address <span className="text-red-500 font-bold">*</span>
                    </label>
                    <textarea
                      name="address"
                      required
                      rows={2}
                      placeholder="House / Flat No., Apartment, Landmark, Street"
                      value={formData.address}
                      onChange={handleChange}
                      onBlur={handleBlur}
                      className={`w-full px-3 py-2 rounded-md border bg-white focus:outline-none transition-colors ${
                        (submitAttempted || touched.address) && formErrors.address
                          ? 'border-red-500 ring-1 ring-red-400 focus:border-red-500'
                          : 'border-gray-300 focus:border-[#C9A45C]'
                      }`}
                    />
                    {(submitAttempted || touched.address) && formErrors.address && (
                      <p className="text-[11px] text-red-600 font-medium mt-1 flex items-center space-x-1">
                        <span>•</span>
                        <span>{formErrors.address}</span>
                      </p>
                    )}
                  </div>

                  {/* City */}
                  <div>
                    <label className="block text-[#4A5B4D] mb-1 font-medium">
                      City <span className="text-red-500 font-bold">*</span>
                    </label>
                    <input
                      type="text"
                      name="city"
                      required
                      placeholder="e.g. Mumbai, Bengaluru, Delhi"
                      value={formData.city}
                      onChange={handleChange}
                      onBlur={handleBlur}
                      className={`w-full px-3 py-2.5 rounded-md border bg-white focus:outline-none transition-colors ${
                        (submitAttempted || touched.city) && formErrors.city
                          ? 'border-red-500 ring-1 ring-red-400 focus:border-red-500'
                          : 'border-gray-300 focus:border-[#C9A45C]'
                      }`}
                    />
                    {(submitAttempted || touched.city) && formErrors.city && (
                      <p className="text-[11px] text-red-600 font-medium mt-1 flex items-center space-x-1">
                        <span>•</span>
                        <span>{formErrors.city}</span>
                      </p>
                    )}
                  </div>

                  {/* PIN Code */}
                  <div>
                    <label className="block text-[#4A5B4D] mb-1 font-medium">
                      PIN Code <span className="text-red-500 font-bold">*</span>
                    </label>
                    <input
                      type="text"
                      name="pincode"
                      maxLength={6}
                      required
                      placeholder="6-digit PIN"
                      value={formData.pincode}
                      onChange={handleChange}
                      onBlur={handleBlur}
                      className={`w-full px-3 py-2.5 rounded-md border bg-white focus:outline-none transition-colors ${
                        (submitAttempted || touched.pincode) && formErrors.pincode
                          ? 'border-red-500 ring-1 ring-red-400 focus:border-red-500'
                          : 'border-gray-300 focus:border-[#C9A45C]'
                      }`}
                    />
                    {(submitAttempted || touched.pincode) && formErrors.pincode && (
                      <p className="text-[11px] text-red-600 font-medium mt-1 flex items-center space-x-1">
                        <span>•</span>
                        <span>{formErrors.pincode}</span>
                      </p>
                    )}
                  </div>
                </div>

                {/* Order Snapshot */}
                <div className="p-3.5 rounded-xl bg-white border border-[#C9A45C]/30 text-xs flex items-center justify-between mt-4">
                  <span className="text-[#4A5B4D]">{cartItems.length} Formulation(s) selected</span>
                  <span className="font-bold text-[#173D2B] text-sm">Total to Pay: ₹{finalTotal}</span>
                </div>

                {/* Continue Button */}
                <div className="pt-2 flex justify-end">
                  <button
                    type="submit"
                    className="w-full sm:w-auto px-8 py-3 rounded-md bg-[#C9A45C] hover:bg-[#DFC282] text-[#102C20] font-bold text-xs tracking-wider uppercase transition-colors shadow flex items-center justify-center space-x-2 cursor-pointer"
                  >
                    <span>Proceed to Payment</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </form>
            )}

            {/* Step 2: Payment Gateway Selection */}
            {step === 2 && (
              <form onSubmit={handleNextStep} className="p-6 space-y-5">
                <div className="flex items-center justify-between">
                  <h4 className="font-serif text-base font-bold text-[#173D2B]">
                    2. Order Confirmation
                  </h4>
                  <button
                    type="button"
                    onClick={() => setStep(1)}
                    className="text-xs text-[#79583B] hover:text-[#173D2B] flex items-center space-x-1 cursor-pointer"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Back to Address</span>
                  </button>
                </div>

                {/* Database / Checkout Error Alert */}
                {checkoutError && (
                  <div className="p-3 bg-red-50 border border-red-200 rounded-lg flex items-start space-x-2 text-xs text-red-700 animate-fadeIn">
                    <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                    <span>{checkoutError}</span>
                  </div>
                )}

                {/* Online payment is disabled until a verified gateway is configured. */}
                <div className="space-y-3">
                  <div className="p-5 rounded-2xl bg-[#DCE5D5]/40 border-2 border-[#173D2B] shadow-sm space-y-3">
                    <div className="flex items-start justify-between">
                      <div className="flex items-center space-x-3">
                        <div className="w-10 h-10 rounded-xl bg-[#173D2B] text-white flex items-center justify-center shrink-0 shadow">
                          <Lock className="w-5 h-5 text-[#C9A45C]" />
                        </div>
                        <div>
                          <span className="font-serif font-bold text-sm text-[#173D2B] block">
                            {testOrdersEnabled ? 'Test Order (No Payment)' : paymentGatewayConfigured ? 'Online Payment (Razorpay)' : 'Online Payment'}
                          </span>
                          <span className="text-xs text-[#4A5B4D]">
                            {testOrdersEnabled ? 'For local testing only. No payment will be taken.' : paymentGatewayConfigured ? 'Pay securely with UPI, Cards, NetBanking or Wallets' : 'Checkout will open when secure online payments are configured.'}
                          </span>
                        </div>
                      </div>
                      <span className="text-[10px] font-bold text-emerald-800 bg-emerald-100/90 border border-emerald-300 px-2.5 py-1 rounded-full uppercase shrink-0">
                        {testOrdersEnabled ? 'TEST MODE' : paymentGatewayConfigured ? '100% ENCRYPTED' : 'Setup Required'}
                      </span>
                    </div>

                    {/* Payment method pills */}
                    {paymentGatewayConfigured && !testOrdersEnabled && (
                      <div className="flex flex-wrap gap-2">
                        {['Instant UPI', 'Google Pay', 'PhonePe', 'Paytm', 'Debit / Credit Card', 'NetBanking'].map(method => (
                          <span key={method} className="px-3 py-1.5 rounded-md border border-gray-300 bg-white text-xs text-[#173D2B] font-medium">
                            {method}
                          </span>
                        ))}
                      </div>
                    )}

                    <div className="p-2.5 rounded-lg bg-emerald-50/80 border border-emerald-200/80 text-[11px] text-emerald-900 flex items-center space-x-2">
                      <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0" />
                      <span>{testOrdersEnabled ? 'Test orders are not paid or dispatched and are excluded from revenue reports.' : 'Only secure online payments are accepted. Cash on delivery is unavailable to guarantee direct, authenticated dispensary dispatch.'}</span>
                    </div>
                  </div>
                  {paymentGatewayConfigured && TURNSTILE_SITE_KEY && (
                    <div className="min-h-[68px] flex justify-center items-center" aria-label="Checkout security verification">
                      <div ref={turnstileContainerRef} />
                    </div>
                  )}
                </div>

                {/* Final Order Amount Summary */}
                <div className="p-4 rounded-xl bg-white border border-[#C9A45C]/30 text-xs space-y-1.5">
                  <div className="flex justify-between">
                    <span className="text-[#4A5B4D]">Recipient</span>
                    <span className="font-semibold text-[#173D2B]">{formData.fullName} ({formData.phone})</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#4A5B4D]">Email Confirmation</span>
                    <span className="text-[#173D2B] font-medium">{formData.email}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#4A5B4D]">Payment Gateway</span>
                      <span className="text-[#173D2B] font-bold text-amber-800">{testOrdersEnabled ? 'Test — no payment' : paymentGatewayConfigured ? 'Online Payment' : 'Not available yet'}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#4A5B4D]">Shipping To</span>
                    <span className="text-[#173D2B] truncate max-w-xs">{formData.address}, {formData.city}, PIN {formData.pincode}</span>
                  </div>
                  <div className="flex justify-between pt-2 border-t border-gray-100 font-bold text-sm">
                    <span className="text-[#173D2B]">Total Payable</span>
                    <span className="text-[#173D2B]">₹{finalTotal}</span>
                  </div>
                </div>

                {/* Confirm Pay Button */}
                <button
                  type="submit"
                  disabled={isProcessing || (!paymentGatewayConfigured && !testOrdersEnabled) || (paymentGatewayConfigured && TURNSTILE_SITE_KEY && !turnstileToken)}
                  className="w-full py-3.5 rounded-md bg-[#C9A45C] hover:bg-[#DFC282] disabled:opacity-50 text-[#102C20] font-bold text-xs tracking-wider uppercase transition-all shadow-lg flex items-center justify-center space-x-2 cursor-pointer"
                >
                  <Lock className="w-4 h-4" />
                  <span>
                    {isProcessing ? 'Opening Payment Gateway...' : testOrdersEnabled ? `PLACE TEST ORDER • ₹${finalTotal}` : paymentGatewayConfigured ? `PAY VIA RAZORPAY • ₹${finalTotal}` : 'ONLINE PAYMENT UNAVAILABLE'}
                  </span>
                </button>
              </form>
            )}

            {/* Step 3: Order Completed Confirmation */}
            {step === 3 && (
              <div className="p-8 text-center space-y-6">
                <div className="w-20 h-20 rounded-full bg-emerald-100 text-emerald-700 mx-auto flex items-center justify-center shadow-inner">
                  <CheckCircle className="w-10 h-10" />
                </div>

                <div>
                  <span className="text-xs tracking-widest text-[#C9A45C] font-semibold uppercase">
                    • Thank You For Your Trust •
                  </span>
                  <h3 className="font-serif text-2xl sm:text-3xl font-bold text-[#173D2B] mt-1">
                    {orderIsTest ? 'Test Order Recorded' : 'Your Sacred Order is Confirmed'}
                  </h3>
                  <p className="text-xs text-[#4A5B4D] mt-2">
                    Order Reference ID: <strong className="text-[#173D2B] font-mono">{orderId}</strong>
                  </p>
                  {orderPaymentId && (
                    <p className="text-[11px] text-emerald-800 font-mono mt-1">
                      Razorpay Payment ID: <strong>{orderPaymentId}</strong>
                    </p>
                  )}
                  {placedDateTime && (
                    <p className="text-[11px] text-[#79583B] mt-1 font-mono">
                      Order Placed: <strong>{placedDateTime}</strong>
                    </p>
                  )}
                </div>

                <div className="p-4 rounded-xl bg-white border border-[#C9A45C]/30 text-xs text-left space-y-2 max-w-md mx-auto">
                  <div className="flex items-center space-x-2 text-emerald-800 font-semibold">
                    <Truck className="w-4 h-4 text-[#173D2B]" />
                    <span>Estimated Delivery: Within 2 to 4 Business Days</span>
                  </div>
                  <p className="text-[#4A5B4D] text-[11px]">
                    {orderIsTest
                      ? `This test order was saved ${orderSyncStatus === 'cloud' ? 'to the shared database' : 'in this browser only'}. No payment was taken and it will not be dispatched.`
                      : <>Your order details are saved. Our apothecary team will contact you at <strong className="text-[#173D2B]">{formData.phone}</strong> with dispatch and tracking updates.</>}
                  </p>
                </div>

                <button
                  onClick={onClose}
                  className="px-8 py-3 rounded-md bg-[#173D2B] hover:bg-[#102C20] text-[#F7F0DF] text-xs font-semibold tracking-wider uppercase transition-colors cursor-pointer"
                >
                  Continue Exploring Vagvat Ayurveda
                </button>
              </div>
            )}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
