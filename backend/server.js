
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const { Resend } = require('resend');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

const ORIGIN = (process.env.SHOPIFY_ORIGIN || '')
  .split(',')
  .map(x => x.trim())
  .filter(Boolean);

if (!process.env.SUPABASE_URL ||
    !(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)) {
  throw new Error('SUPABASE_URL and SUPABASE_SECRET_KEY are required.');
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
);

const BUCKET = 'review-photos';
const resend = process.env.RESEND_API_KEY
  ? new Resend(process.env.RESEND_API_KEY)
  : null;

const appOrigin = cors({
  origin: (origin, cb) => {
    if (!origin || !ORIGIN.length || ORIGIN.includes(origin)) {
      return cb(null, true);
    }
    cb(new Error('Origin not allowed'));
  }
});

app.use(appOrigin);
app.use(express.json({ limit: '1mb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 3 },
  fileFilter: (req, file, cb) => {
    cb(null, /^image\/(jpeg|png|webp|gif)$/.test(file.mimetype));
  }
});

const iso = () => new Date().toISOString();
const id = () => crypto.randomUUID();

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function adminAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';

  if (!process.env.ADMIN_TOKEN || token !== process.env.ADMIN_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

function handleError(res, error, message) {
  console.error(error);
  return res.status(500).json({ error: message });
}

app.use(express.static(require('path').join(__dirname, 'public')));

app.get('/health', (req, res) => {
  res.json({ ok: true });
});

// PUBLIC PRODUCT REVIEWS
app.get('/api/reviews', async (req, res) => {
  try {
    const productId = String(req.query.productId || '');
    if (!productId) {
      return res.status(400).json({ error: 'productId is required' });
    }

    const { data, error } = await supabase
      .from('product_reviews')
      .select('id,product_id,customer_name,rating,title,body,photos,created_at')
      .eq('product_id', productId)
      .eq('status', 'approved')
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.json({
      reviews: (data || []).map(r => ({
        id: r.id,
        productId: r.product_id,
        customerName: r.customer_name,
        rating: r.rating,
        title: r.title,
        body: r.body,
        photos: r.photos || [],
        createdAt: r.created_at
      }))
    });
  } catch (e) {
    handleError(res, e, 'Could not load product reviews.');
  }
});

// PUBLIC STORE REVIEWS
app.get('/api/store-reviews', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('store_reviews')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(15);

    if (error) throw error;

    res.json({
      reviews: (data || []).map(r => ({
        id: r.id,
        customerName: r.customer_name,
        rating: r.rating,
        title: r.title,
        body: r.body,
        createdAt: r.created_at
      }))
    });
  } catch (e) {
    handleError(res, e, 'Could not load store reviews.');
  }
});

// CUSTOMER SUBMITS PRODUCT REVIEW
app.post('/api/reviews', upload.array('photos', 3), async (req, res) => {
  const uploadedPaths = [];

  try {
    const {
      productId, productTitle, productHandle,
      customerName, email, rating, title, body
    } = req.body;

    if (!productId || !customerName || !email || !rating || !title || !body) {
      return res.status(400).json({
        error: 'Please complete all required fields.'
      });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }

    const n = Number(rating);
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      return res.status(400).json({ error: 'Rating must be between 1 and 5.' });
    }

    const reviewId = id();
    const photos = [];

    for (const file of (req.files || [])) {
      const extension = ({
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'image/gif': 'gif'
      })[file.mimetype];

      const filePath = `${reviewId}/${id()}.${extension}`;

      const { error: storageError } = await supabase.storage
        .from(BUCKET)
        .upload(filePath, file.buffer, {
          contentType: file.mimetype,
          upsert: false
        });

      if (storageError) throw storageError;

      uploadedPaths.push(filePath);

      const { data: publicData } = supabase.storage
        .from(BUCKET)
        .getPublicUrl(filePath);

      photos.push({
        url: publicData.publicUrl,
        mime: file.mimetype
      });
    }

    const review = {
      id: reviewId,
      product_id: String(productId),
      product_title: String(productTitle || ''),
      product_handle: String(productHandle || ''),
      customer_name: String(customerName).slice(0, 80),
      email: String(email).slice(0, 200),
      rating: n,
      title: String(title).slice(0, 120),
      body: String(body).slice(0, 3000),
      photos,
      status: 'pending',
      created_at: iso()
    };

    const { error } = await supabase
      .from('product_reviews')
      .insert(review);

    if (error) throw error;

    if (resend && process.env.REVIEW_TO_EMAIL && process.env.RESEND_FROM) {
      const html = `
        <h2>New product review — approval required</h2>
        <p><b>Product:</b> ${escapeHtml(productTitle || productId)}</p>
        <p><b>Customer:</b> ${escapeHtml(customerName)} (${escapeHtml(email)})</p>
        <p><b>Rating:</b> ${n}/5</p>
        <p><b>Title:</b> ${escapeHtml(title)}</p>
        <p>${escapeHtml(body)}</p>
        <p>Review ID: ${reviewId}</p>
        <p>Open your VibeVastr review admin panel to approve or reject.</p>
      `;

      try {
        await resend.emails.send({
          from: process.env.RESEND_FROM,
          to: [process.env.REVIEW_TO_EMAIL],
          subject: `New VibeVastr product review: ${productTitle || productId}`,
          html
        });
      } catch (emailError) {
        console.error('Review email failed:', emailError);
      }
    }

    res.status(201).json({
      ok: true,
      message: 'Review submitted for approval.',
      id: reviewId
    });

  } catch (e) {
    if (uploadedPaths.length) {
      await supabase.storage.from(BUCKET).remove(uploadedPaths);
    }
    handleError(res, e, 'Review could not be submitted.');
  }
});

// ADMIN: GET ALL PRODUCT REVIEWS
app.get('/admin/api/product-reviews', adminAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('product_reviews')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.json({ reviews: data || [] });
  } catch (e) {
    handleError(res, e, 'Could not load product reviews.');
  }
});

// ADMIN: MANUALLY ADD PRODUCT REVIEW
app.post('/admin/api/product-reviews', adminAuth, async (req, res) => {
  try {
    const {
      productId, productTitle, productHandle,
      customerName, email, rating, title, body, status = 'approved'
    } = req.body || {};

    if (!productId || !customerName || !rating || !title || !body) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const n = Number(rating);
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      return res.status(400).json({ error: 'Invalid rating' });
    }

    const reviewId = id();

    const { error } = await supabase.from('product_reviews').insert({
      id: reviewId,
      product_id: String(productId),
      product_title: String(productTitle || ''),
      product_handle: String(productHandle || ''),
      customer_name: String(customerName),
      email: String(email || ''),
      rating: n,
      title: String(title),
      body: String(body),
      photos: [],
      status: status === 'pending' ? 'pending' : 'approved',
      created_at: iso()
    });

    if (error) throw error;

    res.status(201).json({ ok: true, id: reviewId });
  } catch (e) {
    handleError(res, e, 'Could not add product review.');
  }
});

// ADMIN: APPROVE / REJECT / EDIT PRODUCT REVIEW
app.patch('/admin/api/product-reviews/:id', adminAuth, async (req, res) => {
  try {
    const allowed = [
      'customer_name', 'email', 'rating', 'title', 'body',
      'status', 'product_id', 'product_title', 'product_handle'
    ];

    const updates = Object.fromEntries(
      Object.entries(req.body || {}).filter(([k]) => allowed.includes(k))
    );

    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: 'No editable fields provided' });
    }

    if (updates.status && !['pending', 'approved', 'rejected'].includes(updates.status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    if (updates.rating !== undefined) {
      const n = Number(updates.rating);
      if (!Number.isInteger(n) || n < 1 || n > 5) {
        return res.status(400).json({ error: 'Invalid rating' });
      }
      updates.rating = n;
    }

    const { data, error } = await supabase
      .from('product_reviews')
      .update(updates)
      .eq('id', req.params.id)
      .select('id');

    if (error) throw error;
    res.json({ ok: (data || []).length > 0 });
  } catch (e) {
    handleError(res, e, 'Could not update product review.');
  }
});

// ADMIN: DELETE PRODUCT REVIEW
app.delete('/admin/api/product-reviews/:id', adminAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('product_reviews')
      .delete()
      .eq('id', req.params.id)
      .select('id');

    if (error) throw error;
    res.json({ ok: (data || []).length > 0 });
  } catch (e) {
    handleError(res, e, 'Could not delete product review.');
  }
});

// ADMIN: GET STORE REVIEWS
app.get('/admin/api/store-reviews', adminAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('store_reviews')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(15);

    if (error) throw error;
    res.json({ reviews: data || [] });
  } catch (e) {
    handleError(res, e, 'Could not load store reviews.');
  }
});

// ADMIN: ADD STORE REVIEW (MAXIMUM 15)
app.post('/admin/api/store-reviews', adminAuth, async (req, res) => {
  try {
    const { customerName, rating, title, body, createdAt } = req.body || {};

    if (!customerName || !rating || !title || !body) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const n = Number(rating);
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      return res.status(400).json({ error: 'Invalid rating' });
    }

    const { count, error: countError } = await supabase
      .from('store_reviews')
      .select('*', { count: 'exact', head: true });

    if (countError) throw countError;

    if (count >= 15) {
      return res.status(400).json({
        error: 'Maximum 15 store reviews allowed'
      });
    }

    const reviewId = id();

    const { error } = await supabase.from('store_reviews').insert({
      id: reviewId,
      customer_name: String(customerName),
      rating: n,
      title: String(title),
      body: String(body),
      created_at: createdAt || iso()
    });

    if (error) throw error;

    res.status(201).json({ ok: true, id: reviewId });
  } catch (e) {
    handleError(res, e, 'Could not add store review.');
  }
});

// ADMIN: EDIT STORE REVIEW
app.patch('/admin/api/store-reviews/:id', adminAuth, async (req, res) => {
  try {
    const map = {
      customerName: 'customer_name',
      rating: 'rating',
      title: 'title',
      body: 'body',
      createdAt: 'created_at'
    };

    const updates = {};

    for (const [key, value] of Object.entries(req.body || {})) {
      if (map[key]) updates[map[key]] = value;
    }

    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: 'No editable fields' });
    }

    if (updates.rating !== undefined) {
      const n = Number(updates.rating);
      if (!Number.isInteger(n) || n < 1 || n > 5) {
        return res.status(400).json({ error: 'Invalid rating' });
      }
      updates.rating = n;
    }

    const { data, error } = await supabase
      .from('store_reviews')
      .update(updates)
      .eq('id', req.params.id)
      .select('id');

    if (error) throw error;
    res.json({ ok: (data || []).length > 0 });
  } catch (e) {
    handleError(res, e, 'Could not update store review.');
  }
});

// ADMIN: DELETE STORE REVIEW
app.delete('/admin/api/store-reviews/:id', adminAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('store_reviews')
      .delete()
      .eq('id', req.params.id)
      .select('id');

    if (error) throw error;
    res.json({ ok: (data || []).length > 0 });
  } catch (e) {
    handleError(res, e, 'Could not delete store review.');
  }
});

app.listen(PORT, () => {
  console.log(`VibeVastr reviews backend listening on ${PORT}`);
});
