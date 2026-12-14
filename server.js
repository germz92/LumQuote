const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
const ExcelJS = require('exceljs');
const { Document, Packer, Paragraph, TextRun, HeadingLevel, AlignmentType, UnderlineType } = require('docx');
const fs = require('fs');
const session = require('express-session');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { v2: cloudinary } = require('cloudinary');
require('dotenv').config();

// JWT Configuration
const JWT_SECRET = process.env.JWT_SECRET || '84gh29nf89gh2b3v9bgh29g843hfg932hf';
const JWT_EXPIRES_IN = '7d'; // Token expires in 7 days

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors({
  origin: true,
  credentials: true
}));
// Raw body is kept for Stripe webhook signature verification.
// Limit raised to allow base64 contract PDF uploads.
app.use(express.json({
  limit: '25mb',
  verify: (req, res, buf) => { req.rawBody = buf; }
}));

// Cookie parser middleware (inline implementation)
app.use((req, res, next) => {
  req.cookies = {};
  if (req.headers.cookie) {
    req.headers.cookie.split(';').forEach(cookie => {
      const parts = cookie.split('=');
      const name = parts[0].trim();
      let value = parts.slice(1).join('=').trim();
      try {
        value = decodeURIComponent(value);
      } catch {
        // keep raw value
      }
      req.cookies[name] = value;
    });
  }
  next();
});

// Trust proxy for Render/Heroku (needed for secure cookies behind reverse proxy)
const isProduction = process.env.NODE_ENV === 'production';
if (isProduction) {
  app.set('trust proxy', 1);
}

// Session middleware
app.use(session({
  secret: process.env.SESSION_SECRET || 'your-secret-key-change-this',
  resave: false,
  saveUninitialized: false,
  cookie: { 
    secure: isProduction, // true for HTTPS in production
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
  }
}));

function clearAuthCookie(res) {
  const options = ['token=', 'Path=/', 'HttpOnly', 'Max-Age=0', 'SameSite=Lax'];
  if (isProduction) options.push('Secure');
  res.setHeader('Set-Cookie', options.join('; '));
}

function tokenCandidates(req) {
  const header = req.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
  return [req.cookies?.token, header, req.session?.token].filter(Boolean);
}

function authenticateRequest(req, res) {
  const seen = new Set();
  let lastError = null;
  let hadToken = false;
  for (const token of tokenCandidates(req)) {
    if (seen.has(token)) continue;
    seen.add(token);
    hadToken = true;
    try {
      req.user = jwt.verify(token, JWT_SECRET);
      return { ok: true };
    } catch (error) {
      lastError = error;
    }
  }
  if (hadToken) {
    if (req.session) req.session.token = null;
    clearAuthCookie(res);
  }
  return { ok: false, hadToken, error: lastError };
}

// JWT Authentication middleware
function requireAuth(req, res, next) {
  const result = authenticateRequest(req, res);
  if (result.ok) return next();

  if (req.path.startsWith('/api/') && req.path !== '/api/login') {
    return res.status(401).json({ error: result.hadToken ? 'Invalid or expired token' : 'Authentication required' });
  }
  const dest = req.originalUrl && req.originalUrl.startsWith('/') ? req.originalUrl : '';
  const loginUrl = dest && dest !== '/login'
    ? `/login?next=${encodeURIComponent(dest)}`
    : '/login';
  return res.redirect(loginUrl);
}

// API-only auth middleware (returns JSON instead of redirect)
function requireApiAuth(req, res, next) {
  const result = authenticateRequest(req, res);
  if (result.ok) return next();
  return res.status(401).json({ error: result.hadToken ? 'Invalid or expired token' : 'Authentication required' });
}

// Health check for Render (no auth — must return 200)
app.get('/health', (req, res) => {
  res.status(200).json({
    ok: true,
    db: mongoose.connection.readyState === 1 ? 'connected' : 'connecting'
  });
});

// Serve login page without authentication
app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// LumDash SSO Authentication endpoint
// Verifies JWT token from LumDash (uses same JWT_SECRET)
app.post('/api/auth/lumdash', async (req, res) => {
  const { token } = req.body;
  
  if (!token) {
    return res.status(400).json({ success: false, message: 'Token is required' });
  }
  
  try {
    // Verify the token using shared JWT secret
    const decoded = jwt.verify(token, JWT_SECRET);
    
    // LumDash uses: id, fullName, role, email
    // Handle both formats for compatibility
    const lumDashId = decoded.id || decoded.userId || decoded._id;
    const userName = decoded.fullName || decoded.name || 'Unknown User';
    const userEmail = decoded.email || '';
    // Map LumDash roles to valid LumQuote roles (only 'admin' and 'user' are supported)
    // Other roles like 'planner' should be treated as 'user'
    const rawRole = decoded.role || 'user';
    const userRole = (rawRole === 'admin') ? 'admin' : 'user';
    
    console.log('✅ LumDash token verified for:', userName);
    console.log('   Token payload:', JSON.stringify(decoded));
    
    // Find or create local user record
    let localUser = await LumQuoteUser.findOne({ lumDashId: lumDashId });
    
    if (!localUser) {
      const nameParts = splitNameParts(userName);
      localUser = new LumQuoteUser({
        lumDashId: lumDashId,
        name: userName,
        firstName: nameParts.firstName,
        lastName: nameParts.lastName,
        email: userEmail,
        role: userRole
      });
      await localUser.save();
      console.log('✅ Created new LumQuote user:', localUser.name);
    } else {
      applyNamePartsToUser(localUser, userName);
      if (userEmail) localUser.email = userEmail;
      localUser.role = userRole;
      localUser.lastLogin = new Date();
      await localUser.save();
      console.log('✅ Updated existing LumQuote user:', localUser.name);
    }

    await syncProfileImageFromLumDash(localUser, lumDashId, userName, userEmail);

    const profileFromToken = extractProfileImageFromDoc(decoded);
    if (profileFromToken?.url && !localUser.profileImageUrl && !localUser.cloudinaryPublicId) {
      localUser.profileImageUrl = profileFromToken.url;
      localUser.cloudinaryPublicId = profileFromToken.publicId || null;
      await localUser.save();
    }
    
    // Store in session for page-based auth
    req.session.token = token;
    req.session.authenticated = true;
    req.session.user = buildClientUser(localUser);
    
    // Also set a cookie for page navigation auth
    const isProduction = process.env.NODE_ENV === 'production';
    const cookieOptions = [
      `token=${token}`,
      'Path=/',
      'HttpOnly',
      `Max-Age=${7 * 24 * 60 * 60}`,
      'SameSite=Lax'
    ];
    
    // Add Secure flag for HTTPS in production
    if (isProduction) {
      cookieOptions.push('Secure');
    }
    
    res.setHeader('Set-Cookie', cookieOptions.join('; '));
    console.log('🍪 Cookie set for user:', localUser.name, isProduction ? '(Secure)' : '(Local)');
    
    res.json({ 
      success: true,
      user: buildClientUser(localUser)
    });
  } catch (error) {
    console.error('LumDash auth error:', error.message);
    console.error('Full error:', error);
    
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ success: false, message: 'Session expired. Please sign in again.' });
    }
    if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({ success: false, message: 'Invalid token. Please sign in again.' });
    }
    
    res.status(401).json({ success: false, message: 'Authentication failed. Please try again.' });
  }
});

// Verify token endpoint
app.get('/api/verify-token', requireApiAuth, (req, res) => {
  res.json({ 
    success: true, 
    user: req.user 
  });
});

// Current user profile is served after LumQuoteUser model (see LUMQUOTE USER ENDPOINTS)

// Logout endpoint
app.post('/api/logout', (req, res) => {
  // Destroy session
  if (req.session) {
    req.session.destroy();
  }
  
  // Clear the auth cookie
  const isProduction = process.env.NODE_ENV === 'production';
  const cookieOptions = [
    'token=',
    'Path=/',
    'HttpOnly',
    'Max-Age=0', // Expire immediately
    'SameSite=Lax'
  ];
  
  if (isProduction) {
    cookieOptions.push('Secure');
  }
  
  res.setHeader('Set-Cookie', cookieOptions.join('; '));
  console.log('👋 User logged out, cookie cleared');
  
  res.json({ success: true });
});

// Public static assets (JS/CSS/images) — required for authenticated pages to load scripts
function isPublicStaticAsset(pathname) {
  return /\.(js|css|ico|png|jpe?g|gif|svg|webp|woff2?|ttf|map)$/i.test(pathname);
}

// Protect static files and main routes
app.use((req, res, next) => {
  if (req.path === '/health' ||
      req.path === '/login' ||
      req.path === '/api/login' ||
      req.path.startsWith('/api/auth/') ||
      req.path.startsWith('/login.') ||
      req.path.startsWith('/assets/') ||
      req.path === '/inquire' ||              // public website lead form
      req.path.startsWith('/inquire/') ||     // additional public website forms
      req.path === '/estimate' ||             // public photography estimate calculator
      req.path.startsWith('/sign/') ||        // public contract signing (token-protected)
      req.path.startsWith('/invoice/') ||     // public invoice view (token-protected)
      req.path.startsWith('/portal/') ||      // password-protected client portal
      req.path.startsWith('/api/public/') ||  // public CRM data endpoints (token-protected)
      req.path === '/api/admin/google-calendar/callback' ||
      req.path === '/api/stripe/webhook' ||
      isPublicStaticAsset(req.path)) {
    return next();
  }
  requireAuth(req, res, next);
});

// Define custom routes BEFORE static middleware
app.get('/', requireAuth, (req, res) => {
  res.redirect(302, '/quotes');
});

app.get('/quote', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/builder', requireAuth, (req, res) => {
  res.redirect(302, '/quote');
});

app.get('/calculator', requireAuth, (req, res) => {
  res.redirect(302, '/quote');
});

app.get('/admin', requireAuth, (req, res) => {
  if (req.user.role !== 'admin') {
    return res.redirect('/projects');
  }
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/calendar', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'calendar.html'));
});

app.get('/quotes', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'quotes.html'));
});

app.use(express.static('public'));

// MongoDB connection
console.log('Environment check:');
console.log('NODE_ENV:', process.env.NODE_ENV);
console.log('MONGODB_URI exists:', !!process.env.MONGODB_URI);
console.log('MONGODB_URI (masked):', process.env.MONGODB_URI ? process.env.MONGODB_URI.replace(/\/\/.*@/, '//***:***@') : 'Not found');
console.log('All environment variables:', Object.keys(process.env).filter(key => key.includes('MONGO')));

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/LumetryMedia';

if (!process.env.MONGODB_URI) {
  console.warn('⚠️  MONGODB_URI not found in environment variables. Using localhost fallback.');
  console.warn('⚠️  Make sure your .env file is in the root directory and contains MONGODB_URI');
}

mongoose.connect(MONGODB_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
  serverSelectionTimeoutMS: 5000, // Timeout after 5s instead of 30s
})
.then(() => {
  console.log('✅ Connected to MongoDB - LumetryMedia database');
  console.log('✅ Using database:', mongoose.connection.db.databaseName);
})
.catch(err => {
  console.error('❌ MongoDB connection error:', err.message);
  console.error('❌ Connection string being used:', MONGODB_URI.replace(/\/\/.*@/, '//***:***@'));
});

// Service Schema
const serviceSchema = new mongoose.Schema({
  name: { type: String, required: true },
  price: { type: Number, required: true },
  category: { type: String, default: 'photography' },
  description: { type: String, maxlength: 200, default: '' },
  dependsOn: { type: mongoose.Schema.Types.ObjectId, ref: 'Service', default: null },
  dependencyType: { type: String, enum: ['same_day', 'same_quote', null], default: null },
  isSubservice: { type: Boolean, default: false },
  sortOrder: { type: Number, default: 0 }
}, { timestamps: true });

const Service = mongoose.model('Service', serviceSchema, 'website');

// Routes
// Get all services
const ESTIMATE_RATE_NAMES = {
  leadDay: 'Lead Photographer - Full Day',
  additionalDay: 'Additional Photographer - Full Day',
  leadExtraHours: 'Lead Photographer - Additional Hours',
  additionalExtraHours: 'Additional Photographer - Additional Hours',
  liveGallery: 'Live Gallery',
  leadVideoDay: 'Lead Highlight Videographer - Full Day',
  additionalVideoDay: 'Additional Highlight Videographer - Full Day',
  leadVideoExtraHours: 'Lead Highlight Videographer - Additional Hours',
  additionalVideoExtraHours: 'Additional Highlight Videographer - Hourly',
  videoEditWeek: 'Highlight Video Edit - 60-90 sec (1 Week)',
  videoEditSameDay: 'Highlight Video Edit - 60-90 sec (Same Day)'
};

app.get('/api/public/estimate-rates', async (req, res) => {
  try {
    const names = Object.values(ESTIMATE_RATE_NAMES);
    const services = await Service.find({ name: { $in: names } }).select('name price').lean();
    const prices = new Map(services.map((service) => [service.name, Number(service.price) || 0]));
    const missing = names.filter((name) => !prices.has(name));
    if (missing.length) {
      return res.status(500).json({ error: 'Estimate pricing is not configured.' });
    }
    const rates = {};
    for (const [key, name] of Object.entries(ESTIMATE_RATE_NAMES)) {
      rates[key] = prices.get(name);
    }
    res.json({ rates });
  } catch (error) {
    console.error('Error loading estimate rates:', error);
    res.status(500).json({ error: 'Failed to load estimate pricing' });
  }
});

app.get('/api/services', async (req, res) => {
  try {
    const services = await Service.find().populate('dependsOn', 'name').sort({ sortOrder: 1, createdAt: 1 });
    
    // Sort services with subservices appearing after their parents (now considering sortOrder)
    const sortedServices = sortServicesWithSubservices(services);
    
    res.json(sortedServices);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Helper function to sort services with subservices after their parents
function sortServicesWithSubservices(services) {
  const mainServices = services.filter(s => !s.isSubservice).sort((a, b) => a.sortOrder - b.sortOrder);
  const subservices = services.filter(s => s.isSubservice);
  
  const result = [];
  
  mainServices.forEach(mainService => {
    result.push(mainService);
    
    // Add subservices that depend on this main service, sorted by sortOrder
    const relatedSubservices = subservices
      .filter(sub => sub.dependsOn && sub.dependsOn._id.toString() === mainService._id.toString())
      .sort((a, b) => a.sortOrder - b.sortOrder);
    
    result.push(...relatedSubservices);
  });
  
  // Add any orphaned subservices (subservices without valid parent), sorted by sortOrder
  const orphanedSubservices = subservices
    .filter(sub => !sub.dependsOn || !mainServices.find(main => main._id.toString() === sub.dependsOn._id.toString()))
    .sort((a, b) => a.sortOrder - b.sortOrder);
  
  result.push(...orphanedSubservices);
  
  return result;
}

async function validateServiceParent(body, excludeId = null) {
  const isSubservice = !!body.isSubservice;
  const dependsOn = body.dependsOn || null;

  if (Object.prototype.hasOwnProperty.call(body, 'dependsOn') && dependsOn === '') {
    body.dependsOn = null;
  }

  if (isSubservice && !dependsOn) {
    return 'Subservices must have a parent service selected.';
  }

  if (dependsOn) {
    if (excludeId && String(dependsOn) === String(excludeId)) {
      return 'A service cannot depend on itself.';
    }
    const parent = await Service.findById(dependsOn).select('name isSubservice');
    if (!parent) {
      return 'Selected parent service was not found.';
    }
    if (isSubservice && parent.isSubservice) {
      return 'A subservice must attach to a main parent service, not another subservice.';
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, 'dependsOn') && !dependsOn) {
    body.dependsOn = null;
    body.dependencyType = null;
  }

  return null;
}

// Create service
app.post('/api/services', async (req, res) => {
  try {
    const validationError = await validateServiceParent(req.body);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    // Auto-assign sortOrder if not provided
    if (!req.body.sortOrder) {
      const maxSortOrder = await Service.findOne().sort({ sortOrder: -1 }).select('sortOrder');
      req.body.sortOrder = (maxSortOrder?.sortOrder || 0) + 1;
    }
    
    const service = new Service(req.body);
    await service.save();
    await service.populate('dependsOn', 'name');
    res.status(201).json(service);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Update service
app.put('/api/services/:id', async (req, res) => {
  try {
    const validationError = await validateServiceParent(req.body, req.params.id);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const service = await Service.findByIdAndUpdate(req.params.id, req.body, { new: true }).populate('dependsOn', 'name');
    if (!service) {
      return res.status(404).json({ error: 'Service not found' });
    }
    res.json(service);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Delete service
app.delete('/api/services/:id', async (req, res) => {
  try {
    const serviceId = req.params.id;
    
    // Check if any other services depend on this service
    const dependentServices = await Service.find({ dependsOn: serviceId }).select('name');
    
    if (dependentServices.length > 0) {
      const dependentNames = dependentServices.map(s => s.name).join(', ');
      return res.status(400).json({ 
        error: `Cannot delete this service. The following services depend on it: ${dependentNames}. Please remove the dependencies first.`,
        dependentServices: dependentNames
      });
    }
    
    const service = await Service.findByIdAndDelete(serviceId);
    if (!service) {
      return res.status(404).json({ error: 'Service not found' });
    }
    res.json({ message: 'Service deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Validate service dependencies
app.post('/api/validate-service', async (req, res) => {
  try {
    const { serviceId, currentQuote } = req.body;
    const service = await Service.findById(serviceId).populate('dependsOn', 'name');
    
    if (!service) {
      return res.status(404).json({ error: 'Service not found' });
    }
    
    // If no dependency, service can be added
    if (!service.dependsOn) {
      return res.json({ canAdd: true });
    }
    
    const dependencyId = service.dependsOn._id.toString();
    const dependencyName = service.dependsOn.name;
    
    // Check if dependency exists based on type
    let dependencyFound = false;
    
    if (service.dependencyType === 'same_quote') {
      // Check if dependency exists anywhere in the quote
      dependencyFound = currentQuote.days.some(day => 
        day.services.some(s => s.id === dependencyId)
      );
    } else if (service.dependencyType === 'same_day') {
      // For same_day, we need the dayIndex to check
      const { dayIndex } = req.body;
      if (dayIndex !== undefined && currentQuote.days[dayIndex]) {
        dependencyFound = currentQuote.days[dayIndex].services.some(s => s.id === dependencyId);
      }
    }
    
    if (dependencyFound) {
      res.json({ canAdd: true });
    } else {
      res.json({ 
        canAdd: false, 
        error: `Cannot add "${service.name}". It requires "${dependencyName}" to be added ${service.dependencyType === 'same_day' ? 'on the same day' : 'somewhere in the quote'} first.`,
        dependency: {
          name: dependencyName,
          type: service.dependencyType
        }
      });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Generate PDF quote (server Chromium / Puppeteer)
app.post('/api/generate-pdf', async (req, res) => {
  try {
    const { quoteData } = req.body;
    
    const { generatePdfFromHtml, useServerlessChromium } = require('./lib/pdf-generator');
    const pdfMode = useServerlessChromium() ? 'serverless chromium' : 'local puppeteer';
    const startedAt = Date.now();
    console.log(`🔄 Starting PDF generation (${pdfMode})...`);
    
    console.log('📝 Generating HTML content...');
    const html = await generateQuoteHTML(quoteData);
    console.log(`📝 HTML ready (${html.length} chars, ${Date.now() - startedAt}ms)`);
    
    console.log('📄 Creating PDF...');
    const options = {
      format: 'A4',
      margin: {
        top: '20mm',
        right: '20mm',
        bottom: '20mm',
        left: '20mm'
      }
    };
    
    const pdf = await generatePdfFromHtml(html, options);
    
    console.log(`✅ PDF generated successfully (${pdf.length} bytes, ${Date.now() - startedAt}ms)`);
    const currentDate = new Date().toISOString().split('T')[0]; // Format: YYYY-MM-DD
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=lumetry-quote-${currentDate}.pdf`);
    res.send(pdf);
  } catch (error) {
    console.error('❌ PDF generation error:', error.message);
    console.error('❌ Full error:', error);
    
    res.status(500).json({ 
      error: 'Failed to generate PDF. Please try again.',
      details: error.message 
    });
  }
});

// Helper function to format date for PDF
function parseStoredDate(dateString) {
    if (!dateString) return null;
    
    // Handle both old ISO format and new YYYY-MM-DD format
    if (dateString.includes('T')) {
        // Old ISO format - convert to local date
        return new Date(dateString);
    } else {
        // New YYYY-MM-DD format - parse as local date
        const [year, month, day] = dateString.split('-').map(Number);
        return new Date(year, month - 1, day);
    }
}

function formatCurrency(amount) {
    // Check if the amount has decimal places
    const hasDecimals = amount % 1 !== 0;
    
    return amount.toLocaleString('en-US', {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: hasDecimals ? 2 : 0,
        maximumFractionDigits: 2
    });
}

function formatDateForPDF(date) {
    const options = { 
        weekday: 'short', 
        month: 'short', 
        day: 'numeric', 
        year: 'numeric' 
    };
    return date.toLocaleDateString('en-US', options);
}

function formatClientLine(clientName, clientCompany) {
  const name = String(clientName || '').trim();
  const company = String(clientCompany || '').trim();
  if (name && company && name.toLowerCase() !== company.toLowerCase()) {
    return `${name} · ${company}`;
  }
  return name || company || '';
}

async function generateQuoteHTML(quoteData) {
  const { days, subtotal, total, discountPercentage, discountAmount, clientName, clientCompany, quoteTitle, markups, markupsTotal } = quoteData;
  const clientLine = formatClientLine(clientName, clientCompany);
  
  // Get all services for subservice checking
  const allServices = await Service.find();
  
  // Read logo file and convert to base64
  let logoBase64 = '';
  try {
    const logoPath = path.join(__dirname, 'public', 'assets', 'logo.png');
    const logoBuffer = fs.readFileSync(logoPath);
    logoBase64 = `data:image/png;base64,${logoBuffer.toString('base64')}`;
  } catch (error) {
    console.warn('Logo file not found for PDF generation:', error.message);
  }
  
  let servicesHTML = '';
  days.forEach((day, dayIndex) => {
    if (day.services.length > 0) {
      // Generate a row for each service
      day.services.forEach((service, serviceIndex) => {
        const serviceDefinition = allServices.find(s => s._id.toString() === service.id);
        const isSubservice = serviceDefinition?.isSubservice || false;
        const serviceDisplayName = isSubservice ? `└─ ${service.name}` : service.name;
        const serviceDescription = service.description !== undefined ? service.description : (serviceDefinition?.description || '');
        const serviceStyle = isSubservice ? 'color: #64748b; padding-left: 30px;' : 'color: #1e293b;';
        const isTentative = service.tentative || false;
        const tentativeStyle = isTentative ? 'color: #059669;' : '';
        const tentativeLabel = isTentative ? ' (Tentative)' : '';
        
        // Calculate service discount
        const originalPrice = service.price * (service.quantity || 1);
        let serviceDiscountAmount = 0;
        if (service.discount && service.discount.applied && service.discount.value > 0) {
          if (service.discount.type === 'percentage') {
            serviceDiscountAmount = originalPrice * (service.discount.value / 100);
          } else {
            serviceDiscountAmount = service.discount.value;
          }
          serviceDiscountAmount = Math.min(serviceDiscountAmount, originalPrice);
        }
        const finalPrice = originalPrice - serviceDiscountAmount;
        
        // Build price display
        let priceDisplay;
        let priceStyle = 'text-align: right; font-weight: 600;';
        if (isTentative) {
          priceDisplay = `(${formatCurrency(finalPrice)})`;
        } else if (serviceDiscountAmount > 0) {
          priceDisplay = `<div style="text-decoration: line-through; color: #94a3b8; font-size: 10px; margin-bottom: 2px;">${formatCurrency(originalPrice)}</div><div style="color: #10b981; font-weight: 700; font-size: 11px;">${formatCurrency(finalPrice)}</div>`;
          priceStyle = 'text-align: right; vertical-align: middle;';
        } else {
          priceDisplay = formatCurrency(originalPrice);
        }
        
        // Build discount indicator
        const discountIndicator = (service.discount && service.discount.applied && service.discount.value > 0) 
          ? `<br><small style="color: #f59e0b; font-size: 10px; font-weight: 600;">${service.discount.type === 'percentage' ? `${service.discount.value}% off` : `${formatCurrency(service.discount.value)} off`}</small>`
          : '';
        
        const dayLabel = serviceIndex === 0 ? (day.date ? formatDateForPDF(parseStoredDate(day.date)) : `Day ${dayIndex + 1}`) : '';
        
        servicesHTML += `
          <tr${serviceIndex === day.services.length - 1 && dayIndex < days.length - 1 ? ' class="day-separator"' : ''}>
            <td style="${serviceIndex === 0 ? 'font-weight: 600; color: #1e293b;' : ''}">${dayLabel}</td>
            <td style="${serviceStyle} ${tentativeStyle}">
              ${serviceDisplayName}${tentativeLabel}
              ${discountIndicator}
            ${serviceDescription ? `<br><small style="color: #64748b; font-size: 10px; line-height: 1.3;">${serviceDescription}</small>` : ''}
            </td>
            <td style="text-align: center; color: #1e293b;">
              ${service.quantity || 1}
            </td>
            <td style="${priceStyle} ${tentativeStyle}">
              ${priceDisplay}
            </td>
          </tr>
        `;
      });
    } else {
      // Empty day
      const emptyDayLabel = day.date ? formatDateForPDF(parseStoredDate(day.date)) : `Day ${dayIndex + 1}`;
      
      servicesHTML += `
        <tr>
          <td style="font-weight: 600; color: #1e293b;">${emptyDayLabel}</td>
          <td style="color: #64748b; font-style: italic;">
            No services selected
          </td>
          <td style="text-align: center; color: #64748b;">
            -
          </td>
          <td style="text-align: right; color: #64748b;">
            $0
          </td>
        </tr>
      `;
    }
  });
  
  // Add markups as separate line items
  if (markups && markups.length > 0) {
    markups.forEach(markup => {
      servicesHTML += `
        <tr>
          <td style="color: #1e293b;"></td>
          <td style="color: #1e293b;">
            ${markup.name}
            ${markup.description ? `<br><small style="color: #64748b; font-size: 10px; line-height: 1.3;">${markup.description}</small>` : ''}
          </td>
          <td style="text-align: center; color: #1e293b;">
            1
          </td>
          <td style="text-align: right; font-weight: 600; color: #1e293b;">
            ${formatCurrency(markup.markupAmount)}
          </td>
        </tr>
      `;
    });
  }
  
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>${quoteTitle || 'Conference Services Quote'}</title>
      <style>
        body {
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
          line-height: 1.4;
          color: #333;
          max-width: 900px;
          margin: 0 auto;
          padding: 15px;
          font-size: 12px;
        }
        .header {
          text-align: center;
          margin-bottom: 25px;
          border-bottom: 2px solid #4F46E5;
          padding-bottom: 15px;
        }
        .header h1 {
          color: #4F46E5;
          margin: 0;
          font-size: 22px;
        }
        .header p {
          color: #666;
          margin: 8px 0 0 0;
          font-size: 11px;
        }
        table {
          width: 100%;
          border-collapse: collapse;
          margin: 15px 0;
          font-size: 11px;
        }
        th {
          background-color: #f8fafc;
          padding: 10px 8px;
          font-weight: 600;
          border-bottom: 1px solid #e2e8f0;
          color: #374151;
          font-size: 11px;
        }
        th:first-child {
          width: 140px;
        }
        th:nth-child(2) {
          width: 410px;
        }
        th:nth-child(3) {
          width: 80px;
        }
        th:last-child {
          width: 120px;
        }
        td {
          padding: 8px 8px;
          border-bottom: 1px solid #f1f5f9;
          vertical-align: middle;
          font-size: 11px;
        }
        td:first-child {
          width: 140px;
          white-space: nowrap;
        }
        td:nth-child(2) {
          width: 410px;
          word-wrap: break-word;
        }
        td:nth-child(3) {
          width: 80px;
        }
        td:last-child {
          width: 120px;
        }
        .day-separator {
          border-bottom: 2px solid #f1f5f9 !important;
          margin-bottom: 8px;
        }
        .totals {
          margin-top: 20px;
          text-align: right;
          page-break-inside: avoid;
        }
        .totals div {
          margin: 6px 0;
          font-size: 14px;
        }
        .total-final {
          font-weight: bold;
          font-size: 18px;
          color: #4F46E5;
          border-top: 2px solid #4F46E5;
          padding-top: 8px;
          margin-top: 15px;
        }
        .footer {
          margin-top: 25px;
          text-align: center;
          color: #666;
          font-size: 11px;
          page-break-inside: avoid;
          page-break-before: avoid;
        }
        .contact {
          color: #4F46E5;
          font-weight: 600;
        }
        .bold {
          font-weight: bold;
        }
        
        /* Page break control */
        .totals-and-footer {
          page-break-inside: avoid;
          page-break-before: avoid;
        }
        
        /* Ensure table rows don't break awkwardly */
        tr {
          page-break-inside: avoid;
        }
        
        /* Keep day groups together when possible */
        .day-group {
          page-break-inside: avoid;
        }
      </style>
    </head>
    <body>
             <div class="header">
         ${logoBase64 ? `<img src="${logoBase64}" alt="Lumetry Media" style="max-height: 80px; margin-bottom: 20px;">` : ''}
         <h1>${quoteTitle || 'Conference Services Quote'}</h1>
         <p>Professional photography and/or videography services</p>
         <p><strong>Created on:</strong> ${new Date().toLocaleDateString()}${clientLine ? ` | <strong>Client:</strong> ${clientLine}` : ''}</p>
       </div>
      
      <table>
        <thead>
          <tr>
            <th style="text-align: left;">Day</th>
            <th style="text-align: left;">Service</th>
            <th style="text-align: center;">Qty</th>
            <th style="text-align: right;">Price</th>
          </tr>
        </thead>
        <tbody>
          ${servicesHTML}
        </tbody>
      </table>
      
      <div class="totals-and-footer">
        <div class="totals">
          ${(discountPercentage > 0 || (markupsTotal && markupsTotal > 0)) ? `
            <div>Subtotal: ${formatCurrency(subtotal)}</div>
            ${markupsTotal && markupsTotal > 0 ? `<div>Markups: ${formatCurrency(markupsTotal)}</div>` : ''}
            ${discountPercentage > 0 ? `<div>Discount (${discountPercentage}%): -${formatCurrency(discountAmount)}</div>` : ''}
            <div class="total-final">Grand Total: ${formatCurrency(total)}</div>
          ` : `
            <div class="total-final">Grand Total: ${formatCurrency(total)}</div>
          `}
          ${(() => {
            const tentativeSubtotal = days.reduce((total, day) => {
              return total + day.services.reduce((dayTotal, service) => {
                return dayTotal + (service.tentative ? (service.price * (service.quantity || 1)) : 0);
              }, 0);
            }, 0);
            if (tentativeSubtotal > 0) {
              const tentativeDiscountAmount = tentativeSubtotal * (discountPercentage / 100);
              const finalTentativeTotal = tentativeSubtotal - tentativeDiscountAmount;
              return `<div style="color: #059669; font-weight: 600; margin-top: 8px;">Tentative Total: (${formatCurrency(finalTentativeTotal)})</div>`;
            }
            return '';
          })()}
        </div>
        
        <div class="footer">
          <p><strong>* Pricing may change. This is a quote, not an official invoice</strong></p>
          ${(() => {
            const hasTentativeServices = days.some(day => 
              day.services.some(service => service.tentative)
            );
            if (hasTentativeServices) {
              return `<p style="color: #059669; font-weight: 600; margin-top: 8px;"><strong>* Tentative services are not included in the Grand Total</strong></p>`;
            }
            return '';
          })()}
          <p class="contact">Contact us for any questions - sales@lumetrymedia.com</p>
        </div>
      </div>
    </body>
    </html>
  `;
}

// Generate Excel quote
app.post('/api/generate-excel', async (req, res) => {
  try {
    const { quoteData, quoteName, enableBorders = true } = req.body;
    const { days, subtotal, total, discountPercentage, discountAmount, clientName, clientCompany, quoteTitle, markups, markupsTotal } = quoteData;
    const clientLine = formatClientLine(clientName, clientCompany);
    
    console.log('🔄 Starting Excel generation...');
    
    // Get all services for subservice checking
    const allServices = await Service.find();
    
    // Check if any service has a per-event discount
    const hasPerEventDiscount = days.some(day => 
      day.services.some(service => 
        service.discount && service.discount.applied && service.discount.value > 0
      )
    );
    
    // Create workbook and worksheet
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Quote');
    
    // Set column headers dynamically based on whether discounts exist
    const columns = [
      { header: 'Date', key: 'date' },
      { header: 'Item', key: 'item' },
      { header: 'Qty', key: 'qty' },
      { header: 'Rate', key: 'rate' }
    ];
    
    if (hasPerEventDiscount) {
      columns.push({ header: 'Discount', key: 'discount' });
    }
    
    columns.push(
      { header: 'Price', key: 'price' },
      { header: 'Description', key: 'description' }
    );
    
    worksheet.columns = columns;
    
    // Determine last column letter based on whether discount column exists
    const lastColLetter = hasPerEventDiscount ? 'G' : 'F';
    const numColumns = hasPerEventDiscount ? 7 : 6;
    
    let currentRow = 1;
    
    // Add title row if provided
    if (quoteTitle) {
      worksheet.mergeCells(`A1:${lastColLetter}1`);
      const titleRow = worksheet.getRow(1);
      titleRow.getCell(1).value = quoteTitle;
      titleRow.getCell(1).font = { bold: true, name: 'Arial', size: 11 };
      titleRow.getCell(1).alignment = { horizontal: 'center' };
      titleRow.getCell(1).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFD3D3D3' }
      };
      currentRow++;
    }
    
    // Add client name row if provided
    if (clientLine) {
      worksheet.mergeCells(`A${currentRow}:${lastColLetter}${currentRow}`);
      const clientRow = worksheet.getRow(currentRow);
      clientRow.getCell(1).value = clientLine;
      clientRow.getCell(1).font = { bold: true, name: 'Arial', size: 11 };
      clientRow.getCell(1).alignment = { horizontal: 'center' };
      clientRow.getCell(1).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFD3D3D3' }
      };
      currentRow++;
    }
    
    // Add headers row
    const headerRow = worksheet.getRow(currentRow);
    const headerValues = ['Date', 'Item', 'Qty', 'Rate'];
    if (hasPerEventDiscount) {
      headerValues.push('Discount');
    }
    headerValues.push('Price', 'Description');
    headerRow.values = headerValues;
    headerRow.font = { bold: true, name: 'Arial', size: 11 };
    headerRow.alignment = { horizontal: 'center' };
    
    // Apply gray background to all columns
    for (let col = 1; col <= numColumns; col++) {
      headerRow.getCell(col).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFD3D3D3' } // Light gray background
      };
    }
    
    currentRow++;
    
    // Process each day
    days.forEach((day, dayIndex) => {
      if (day.services.length > 0) {
        day.services.forEach((service, serviceIndex) => {
          const isTentative = service.tentative || false;
          const serviceName = isTentative ? `${service.name} (Tentative)` : service.name;
          
          // Get service definition for description
          const serviceDefinition = allServices.find(s => s._id.toString() === service.id);
          const serviceDescription = service.description !== undefined ? service.description : (serviceDefinition?.description || '');
          
          // Show date only on first service of each day
          const dateDisplay = serviceIndex === 0 
            ? (day.date ? formatDateForExcel(parseStoredDate(day.date)) : `Day ${dayIndex + 1}`)
            : '';
          
          // Calculate service discount
          const originalPrice = service.price * service.quantity;
          let serviceDiscountAmount = 0;
          let discountDisplay = '';
          
          if (service.discount && service.discount.applied && service.discount.value > 0) {
            if (service.discount.type === 'percentage') {
              serviceDiscountAmount = originalPrice * (service.discount.value / 100);
              discountDisplay = `${service.discount.value}%`;
            } else {
              serviceDiscountAmount = service.discount.value;
              discountDisplay = formatCurrency(service.discount.value);
            }
            serviceDiscountAmount = Math.min(serviceDiscountAmount, originalPrice);
          }
          
          const finalPrice = originalPrice - serviceDiscountAmount;
          
          const rate = formatCurrency(service.price);
          const price = isTentative ? `(${formatCurrency(finalPrice)})` : formatCurrency(finalPrice);
          
          // Build row data conditionally
          const rowData = {
            date: dateDisplay,
            item: serviceName,
            qty: service.quantity,
            rate: rate
          };
          
          if (hasPerEventDiscount) {
            rowData.discount = discountDisplay;
          }
          
          rowData.price = price;
          rowData.description = serviceDescription;
          
          const row = worksheet.addRow(rowData);
          
          // Set Arial font for all cells first
          row.font = { name: 'Arial', size: 11 };
          
          // Make dates bold and right-aligned (override after base font)
          if (dateDisplay) {
            row.getCell('date').font = { bold: true, name: 'Arial', size: 11 };
            row.getCell('date').alignment = { horizontal: 'right' };
          }
          
          // Set quantity column to left-aligned
          row.getCell('qty').alignment = { horizontal: 'left' };
          
          // Set discount column styling if it exists
          if (hasPerEventDiscount) {
            row.getCell('discount').alignment = { horizontal: 'center' };
          }
          
          // Enable text wrapping for description column
          if (serviceDescription) {
            row.getCell('description').alignment = { wrapText: true, vertical: 'top' };
            // Set minimum row height to accommodate wrapped text
            row.height = Math.max(20, Math.ceil(serviceDescription.length / 60) * 15);
          }
          
          currentRow++;
        });
      } else {
        // Empty day
        const dateDisplay = day.date 
          ? formatDateForExcel(parseStoredDate(day.date))
          : `Day ${dayIndex + 1}`;
        
        const emptyRowData = {
          date: dateDisplay,
          item: 'No services selected',
          qty: 0,
          rate: '$0'
        };
        
        if (hasPerEventDiscount) {
          emptyRowData.discount = '';
        }
        
        emptyRowData.price = '$0';
        emptyRowData.description = '';
        
        const row = worksheet.addRow(emptyRowData);
        
        // Set Arial font for all cells first
        row.font = { name: 'Arial', size: 11 };
        
        // Make dates bold and right-aligned (override after base font)
        row.getCell('date').font = { bold: true, name: 'Arial', size: 11 };
        row.getCell('date').alignment = { horizontal: 'right' };
        
        // Set quantity column to left-aligned
        row.getCell('qty').alignment = { horizontal: 'left' };
        currentRow++;
      }
    });
    
    // Add markups as line items
    if (markups && markups.length > 0) {
      markups.forEach(markup => {
        const markupRowData = {
          date: '',
          item: markup.name,
          qty: 1,
          rate: formatCurrency(markup.markupAmount)
        };
        
        if (hasPerEventDiscount) {
          markupRowData.discount = '';
        }
        
        markupRowData.price = formatCurrency(markup.markupAmount);
        markupRowData.description = markup.description || '';
        
        const row = worksheet.addRow(markupRowData);
        
        // Set Arial font for all cells
        row.font = { name: 'Arial', size: 11 };
        
        // Set quantity column to left-aligned
        row.getCell('qty').alignment = { horizontal: 'left' };
        
        // Enable text wrapping for description column if there's a description
        if (markup.description) {
          row.getCell('description').alignment = { wrapText: true, vertical: 'top' };
          row.height = Math.max(20, Math.ceil(markup.description.length / 60) * 15);
        }
        
        currentRow++;
      });
    }
    
    // Add empty row
    worksheet.addRow({});
    currentRow++;
    
    // Add summary rows based on discount or markups
    if (discountPercentage > 0 || (markupsTotal && markupsTotal > 0)) {
      // Subtotal row
      const subtotalRowData = {
        date: '',
        item: '',
        qty: '',
        rate: ''
      };
      
      if (hasPerEventDiscount) {
        subtotalRowData.discount = '';
      }
      
      subtotalRowData.price = formatCurrency(subtotal);
      subtotalRowData.description = 'Subtotal';
      
      const subtotalRow = worksheet.addRow(subtotalRowData);
      subtotalRow.getCell('description').alignment = { horizontal: 'left' };
      subtotalRow.font = { name: 'Arial', size: 11 };
      
      // Markups row (if any)
      if (markupsTotal && markupsTotal > 0) {
        const markupsRowData = {
          date: '',
          item: '',
          qty: '',
          rate: ''
        };
        
        if (hasPerEventDiscount) {
          markupsRowData.discount = '';
        }
        
        markupsRowData.price = formatCurrency(markupsTotal);
        markupsRowData.description = 'Markups';
        
        const markupsRow = worksheet.addRow(markupsRowData);
        markupsRow.getCell('description').alignment = { horizontal: 'left' };
        markupsRow.font = { name: 'Arial', size: 11 };
      }
      
      // Discount row (if any)
      if (discountPercentage > 0) {
        const discountRowData = {
          date: '',
          item: `${discountPercentage}% Global Discount`,
          qty: '',
          rate: ''
        };
        
        if (hasPerEventDiscount) {
          discountRowData.discount = '';
        }
        
        discountRowData.price = formatCurrency(discountAmount);
        discountRowData.description = 'Discount';
        
        const discountRow = worksheet.addRow(discountRowData);
        discountRow.getCell('description').alignment = { horizontal: 'left' };
        discountRow.font = { name: 'Arial', size: 11 };
      }
      
      // Grand Total row
      const grandTotalRowData = {
        date: '',
        item: '',
        qty: '',
        rate: ''
      };
      
      if (hasPerEventDiscount) {
        grandTotalRowData.discount = '';
      }
      
      grandTotalRowData.price = formatCurrency(total);
      grandTotalRowData.description = 'Grand Total';
      
      const grandTotalRow = worksheet.addRow(grandTotalRowData);
      grandTotalRow.getCell('description').alignment = { horizontal: 'left' };
      // Set base font first, then override specific cells
      grandTotalRow.font = { name: 'Arial', size: 11 };
      grandTotalRow.getCell('description').font = { bold: true, name: 'Arial', size: 11 };
      grandTotalRow.getCell('price').font = { bold: true, name: 'Arial', size: 11 };
      grandTotalRow.getCell('description').fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFD3D3D3' } // Light gray background
      };
      grandTotalRow.getCell('price').fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFD3D3D3' } // Light gray background
      };
    } else {
      // Grand Total row only
      const grandTotalRowData = {
        date: '',
        item: '',
        qty: '',
        rate: ''
      };
      
      if (hasPerEventDiscount) {
        grandTotalRowData.discount = '';
      }
      
      grandTotalRowData.price = formatCurrency(total);
      grandTotalRowData.description = 'Grand Total';
      
      const grandTotalRow = worksheet.addRow(grandTotalRowData);
      grandTotalRow.getCell('description').alignment = { horizontal: 'left' };
      // Set base font first, then override specific cells
      grandTotalRow.font = { name: 'Arial', size: 11 };
      grandTotalRow.getCell('description').font = { bold: true, name: 'Arial', size: 11 };
      grandTotalRow.getCell('price').font = { bold: true, name: 'Arial', size: 11 };
      grandTotalRow.getCell('description').fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFD3D3D3' } // Light gray background
      };
      grandTotalRow.getCell('price').fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFD3D3D3' } // Light gray background
      };
    }
    
    // Add tentative total (sum of only tentative services with discount applied)
    const tentativeSubtotal = days.reduce((total, day) => {
      return total + day.services.reduce((dayTotal, service) => {
        return dayTotal + (service.tentative ? (service.price * service.quantity) : 0);
      }, 0);
    }, 0);
    
    if (tentativeSubtotal > 0) {
      const tentativeDiscountAmount = tentativeSubtotal * (discountPercentage / 100);
      const finalTentativeTotal = tentativeSubtotal - tentativeDiscountAmount;
      
      const tentativeRowData = {
        date: '',
        item: '',
        qty: '',
        rate: ''
      };
      
      if (hasPerEventDiscount) {
        tentativeRowData.discount = '';
      }
      
      tentativeRowData.price = `(${formatCurrency(finalTentativeTotal)})`;
      tentativeRowData.description = 'Tentative Total';
      
      const tentativeRow = worksheet.addRow(tentativeRowData);
      tentativeRow.getCell('description').alignment = { horizontal: 'left' };
      tentativeRow.font = { name: 'Arial', size: 11 };
    }
    
    // Add borders to all used cells for grid lines (if enabled)
    if (enableBorders) {
      try {
        const lastRow = worksheet.lastRow?.number || currentRow;
        const lastCol = numColumns; // Dynamic based on whether discount column exists
        
        // Ensure we have valid row numbers
        if (lastRow > 0 && lastCol > 0) {
        // Define border style
        const borderStyle = {
          top: { style: 'thin', color: { argb: 'FF000000' } },
          left: { style: 'thin', color: { argb: 'FF000000' } },
          bottom: { style: 'thin', color: { argb: 'FF000000' } },
          right: { style: 'thin', color: { argb: 'FF000000' } }
        };
        
        // Apply borders to all cells in the used range
        for (let row = 1; row <= Math.min(lastRow, 1000); row++) { // Limit to prevent memory issues
          for (let col = 1; col <= lastCol; col++) {
            try {
              const cell = worksheet.getCell(row, col);
              cell.border = borderStyle;
            } catch (cellError) {
              console.warn(`⚠️ Could not apply border to cell ${row},${col}:`, cellError.message);
            }
          }
        }
          console.log(`✅ Borders applied to ${lastRow} rows and ${lastCol} columns`);
        } else {
          console.warn('⚠️ Invalid row/column numbers, skipping border application');
        }
      } catch (borderError) {
        console.error('❌ Error applying borders:', borderError.message);
        // Continue without borders if there's an issue
      }
    } else {
      console.log('📝 Borders disabled for this export');
    }
    
    // Auto-fit column widths based on content
    console.log('🔄 Auto-fitting column widths...');
    try {
      // Define column-specific default and maximum widths dynamically
      const columnSettings = {
        'A': { autofit: true, max: 35 },   // Date column - always autofit
        'B': { default: 25, max: 50 },     // Item column
        'C': { default: 5, max: 8 },       // Qty column - small default
        'D': { default: 8, max: 12 }       // Rate column - small default
      };
      
      if (hasPerEventDiscount) {
        // With discount column
        columnSettings['E'] = { default: 10, max: 15 };  // Discount column - small default
        columnSettings['F'] = { default: 10, max: 15 };  // Price column - small default
        columnSettings['G'] = { default: 30, max: 60 };  // Description column
      } else {
        // Without discount column
        columnSettings['E'] = { default: 10, max: 15 };  // Price column - small default
        columnSettings['F'] = { default: 30, max: 60 };  // Description column
      }
      
      worksheet.columns.forEach((column, index) => {
        let maxLength = 0;
        const columnLetter = String.fromCharCode(65 + index); // A, B, C, etc.
        const settings = columnSettings[columnLetter] || { default: 8, max: 20 };
        
        // Check each cell in the column to find the longest content
        worksheet.getColumn(columnLetter).eachCell({ includeEmpty: false }, (cell) => {
          let cellValue = '';
          
          if (cell.value) {
            cellValue = cell.value.toString();
            
            // Handle wrapped text - estimate line breaks
            if (cell.alignment && cell.alignment.wrapText) {
              // For wrapped text, consider the width needed for readability
              const words = cellValue.split(' ');
              const longestWord = Math.max(...words.map(word => word.length));
              maxLength = Math.max(maxLength, longestWord);
            } else {
              maxLength = Math.max(maxLength, cellValue.length);
            }
          }
        });
        
        // Calculate width based on column type
        let calculatedWidth;
        if (settings.autofit) {
          // Date column: always autofit to content with padding, cap at max
          calculatedWidth = Math.min(maxLength + 3, settings.max);
        } else if (maxLength + 2 > settings.default) {
          // Other columns: use default unless content needs more space
          calculatedWidth = Math.min(maxLength + 2, settings.max);
        } else {
          // Content fits in default width
          calculatedWidth = settings.default;
        }
        
        column.width = calculatedWidth;
        
        const widthType = settings.autofit ? 'autofit' : `default ${settings.default}`;
        console.log(`📏 Column ${columnLetter} (${column.header || 'Unknown'}): ${maxLength} chars -> ${widthType}, calculated ${calculatedWidth}`);
      });
      
      console.log('✅ Column widths auto-fitted successfully');
    } catch (autofitError) {
      console.error('❌ Error auto-fitting columns:', autofitError.message);
      // Continue without auto-fitting if there's an issue
    }
    
    // Generate Excel buffer
    console.log('🔄 Generating Excel buffer...');
    const excelBuffer = await workbook.xlsx.writeBuffer();
    
    // Validate buffer
    if (!excelBuffer || excelBuffer.length === 0) {
      throw new Error('Generated Excel buffer is empty or invalid');
    }
    
    console.log(`✅ Excel buffer generated successfully (${excelBuffer.length} bytes)`);
    
    // Generate filename using same convention as PDF
    const currentDate = new Date().toISOString().split('T')[0];
    let filename;
    
    if (quoteTitle) {
      // Sanitize quote title for filename
      const sanitizedTitle = quoteTitle.replace(/[^a-zA-Z0-9\s-]/g, '').replace(/\s+/g, '-').toLowerCase();
      filename = `${sanitizedTitle}-${currentDate}.xlsx`;
    } else {
      filename = `lumetry-quote-${currentDate}.xlsx`;
    }
    
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
    res.send(excelBuffer);
    
  } catch (error) {
    console.error('❌ Excel generation error:', error.message);
    console.error('❌ Full error stack:', error.stack);
    
    // Send a more specific error response
    const errorMessage = error.message || 'Unknown error occurred';
    res.status(500).json({ 
      error: 'Failed to generate Excel file. Please try again.',
      details: errorMessage,
      timestamp: new Date().toISOString()
    });
  }
});

// Generate DOCX quote
app.post('/api/generate-docx', async (req, res) => {
  try {
    const { quoteData, quoteName } = req.body;
    const { days, subtotal, total, discountPercentage, discountAmount, clientName, clientCompany, quoteTitle, markups, markupsTotal } = quoteData;
    const clientLine = formatClientLine(clientName, clientCompany);
    
    console.log('🔄 Starting DOCX generation...');
    
    // Load all services to get category information
    const allServices = await Service.find({});
    const serviceMap = {};
    allServices.forEach(service => {
      serviceMap[service._id.toString()] = service;
    });
    
    // Create document content
    const children = [];
    
    // Header with quote name and client name
    if (quoteTitle || clientLine) {
      children.push(
        new Paragraph({
          children: [
            new TextRun({
              text: quoteTitle || 'Quote',
              bold: true,
              size: 28,
            }),
          ],
          alignment: AlignmentType.CENTER,
          spacing: { after: 200 },
        })
      );
      
      if (clientLine) {
        children.push(
          new Paragraph({
            children: [
              new TextRun({
                text: `Client: ${clientLine}`,
                size: 24,
              }),
            ],
            alignment: AlignmentType.CENTER,
            spacing: { after: 400 },
          })
        );
      }
    }
    
    // Filter out tentative services and process days
    const processedDays = days.map(day => ({
      ...day,
      services: day.services.filter(service => !service.tentative)
    })).filter(day => day.services.length > 0); // Remove days with no non-tentative services
    
    // Add days with services grouped by categories
    processedDays.forEach((day, dayIndex) => {
      // Day header (centered)
      const dayHeader = day.date ? formatDateForDocx(day.date) : `Day ${dayIndex + 1}`;
      children.push(
        new Paragraph({
          children: [
            new TextRun({
              text: dayHeader,
              bold: true,
              size: 24,
            }),
          ],
          alignment: AlignmentType.CENTER,
          spacing: { before: dayIndex > 0 ? 300 : 0, after: 200 },
        })
      );
      
      // Group services by category
      const servicesByCategory = {};
      day.services.forEach(service => {
        // Look up the service definition to get category
        const serviceDefinition = serviceMap[service.id];
        const category = serviceDefinition?.category || 'Other';
        if (!servicesByCategory[category]) {
          servicesByCategory[category] = [];
        }
        servicesByCategory[category].push(service);
      });
      
      let dayTotal = 0;
      
      // Process each category
      Object.keys(servicesByCategory).sort().forEach(category => {
        const categoryServices = servicesByCategory[category];
        let categoryTotal = 0;
        
        // Category header
        children.push(
          new Paragraph({
            children: [
              new TextRun({
                text: category,
                bold: true,
                size: 22,
              }),
            ],
            spacing: { before: 100, after: 50 },
          })
        );
        
        // Services in this category
        categoryServices.forEach(service => {
          const originalTotal = service.price * service.quantity;
          
          // Calculate service discount
          let serviceDiscountAmount = 0;
          let discountText = '';
          
          if (service.discount && service.discount.applied && service.discount.value > 0) {
            if (service.discount.type === 'percentage') {
              serviceDiscountAmount = originalTotal * (service.discount.value / 100);
              discountText = `${service.discount.value}% off`;
            } else {
              serviceDiscountAmount = service.discount.value;
              discountText = `$${service.discount.value.toFixed(2)} off`;
            }
            serviceDiscountAmount = Math.min(serviceDiscountAmount, originalTotal);
          }
          
          const finalTotal = originalTotal - serviceDiscountAmount;
          categoryTotal += finalTotal;
          dayTotal += finalTotal;
          
          // Build the service line with discount
          const textRuns = [
            new TextRun({
              text: `• ${service.name} (Qty: ${service.quantity}`,
              size: 22,
            })
          ];
          
          // Add discount text if applicable
          if (discountText) {
            textRuns.push(
              new TextRun({
                text: ` - ${discountText}`,
                size: 22,
              })
            );
          }
          
          textRuns.push(
            new TextRun({
              text: ' - ',
              size: 22,
            })
          );
          
          // Add unit rate
          textRuns.push(
            new TextRun({
              text: `$${service.price.toFixed(2)}`,
              size: 22,
            })
          );
          
          textRuns.push(
            new TextRun({
              text: `): $${finalTotal.toFixed(2)}`,
              size: 22,
            })
          );
          
          children.push(
            new Paragraph({
              children: textRuns,
              spacing: { after: 50 },
              indent: { left: 360 }, // Indent for bullet points
            })
          );
        });
        
        // Category total
        children.push(
          new Paragraph({
            children: [
              new TextRun({
                text: `Category Total: $${categoryTotal.toFixed(2)}`,
                bold: true,
                size: 22,
              }),
            ],
            spacing: { before: 50, after: 100 },
            indent: { left: 360 },
          })
        );
      });
      
      // Day total
      children.push(
        new Paragraph({
          children: [
            new TextRun({
              text: `Day Total: $${dayTotal.toFixed(2)}`,
              bold: true,
              size: 24,
            }),
          ],
          spacing: { before: 100, after: 200 },
        })
      );
    });
    
    // Grand total section
    if (processedDays.length > 0) {
      children.push(
        new Paragraph({
          children: [
            new TextRun({
              text: "Quote Summary",
              bold: true,
              size: 24,
              underline: {
                type: UnderlineType.SINGLE,
              },
            }),
          ],
          spacing: { before: 400, after: 200 },
        })
      );
      
      // Subtotal
      children.push(
        new Paragraph({
          children: [
            new TextRun({
              text: `Subtotal: $${subtotal.toFixed(2)}`,
              size: 22,
            }),
          ],
          spacing: { after: 50 },
        })
      );
      
      // Markups (if applicable)
      if (markupsTotal && markupsTotal > 0) {
        children.push(
          new Paragraph({
            children: [
              new TextRun({
                text: `Markups: $${markupsTotal.toFixed(2)}`,
                size: 22,
              }),
            ],
            spacing: { after: 50 },
          })
        );
      }
      
      // Discount (if applicable)
      if (discountPercentage > 0) {
        children.push(
          new Paragraph({
            children: [
              new TextRun({
                text: `Discount (${discountPercentage}%): -$${discountAmount.toFixed(2)}`,
                size: 22,
              }),
            ],
            spacing: { after: 50 },
          })
        );
      }
      
      // Grand total
      children.push(
        new Paragraph({
          children: [
            new TextRun({
              text: `Total: $${total.toFixed(2)}`,
              bold: true,
              size: 26,
            }),
          ],
          spacing: { before: 100 },
        })
      );
    }
    
    // Create the document
    const doc = new Document({
      sections: [
        {
          properties: {},
          children: children,
        },
      ],
    });
    
    console.log('📄 Creating DOCX buffer...');
    const docxBuffer = await Packer.toBuffer(doc);
    
    // Validate buffer
    if (!docxBuffer || docxBuffer.length === 0) {
      throw new Error('Generated DOCX buffer is empty or invalid');
    }
    
    console.log(`✅ DOCX buffer generated successfully (${docxBuffer.length} bytes)`);
    
    // Generate filename using same convention as Excel
    const currentDate = new Date().toISOString().split('T')[0];
    let filename;
    
    if (quoteTitle) {
      // Sanitize quote title for filename
      const sanitizedTitle = quoteTitle.replace(/[^a-zA-Z0-9\s-]/g, '').replace(/\s+/g, '-').toLowerCase();
      filename = `${sanitizedTitle}-${currentDate}.docx`;
    } else {
      filename = `lumetry-quote-${currentDate}.docx`;
    }
    
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
    res.send(docxBuffer);
    
  } catch (error) {
    console.error('❌ DOCX generation error:', error.message);
    console.error('❌ Full error stack:', error.stack);
    
    // Send a more specific error response
    const errorMessage = error.message || 'Unknown error occurred';
    res.status(500).json({ 
      error: 'Failed to generate DOCX file. Please try again.',
      details: errorMessage,
      timestamp: new Date().toISOString()
    });
  }
});

function formatDateForDocx(dateString) {
  try {
    const date = new Date(dateString);
    if (isNaN(date.getTime())) {
      throw new Error('Invalid date');
    }
    
    const options = { 
      weekday: 'long', 
      year: 'numeric', 
      month: 'long', 
      day: 'numeric'
    };
    
    return date.toLocaleDateString('en-US', options);
  } catch (error) {
    console.error('Date formatting error:', error);
    return dateString || 'No Date Set';
  }
}

function formatDateForExcel(date) {
  const options = { 
    weekday: 'long', 
    month: 'long', 
    day: 'numeric', 
    year: 'numeric' 
  };
  return date.toLocaleDateString('en-US', options);
}

// Initialize default services
async function initializeServices() {
  try {
    // Wait for database connection
    if (mongoose.connection.readyState !== 1) {
      console.log('⏳ Waiting for database connection...');
      await new Promise((resolve, reject) => {
        mongoose.connection.once('connected', resolve);
        mongoose.connection.once('error', reject);
        setTimeout(() => reject(new Error('Database connection timeout')), 10000);
      });
    }

    const count = await Service.countDocuments();
    console.log(`📊 Found ${count} existing services in database`);
    
    // Check if any services need sortOrder assignment
    const servicesWithoutSortOrder = await Service.find({ $or: [{ sortOrder: { $exists: false } }, { sortOrder: 0 }] });
    if (servicesWithoutSortOrder.length > 0) {
      console.log(`🔄 Assigning sortOrder to ${servicesWithoutSortOrder.length} existing services`);
      for (let i = 0; i < servicesWithoutSortOrder.length; i++) {
        await Service.findByIdAndUpdate(servicesWithoutSortOrder[i]._id, { sortOrder: i + 1 });
      }
      console.log('✅ sortOrder assigned to existing services');
    }
    
    if (count === 0) {
      const defaultServices = [
        { name: 'Event Photography', price: 800, category: 'Photography', sortOrder: 1 },
        { name: 'Event Videography', price: 1200, category: 'Videography', sortOrder: 2 },
        { name: 'Headshot Booth', price: 500, category: 'Headshot Booth', sortOrder: 3 },
        { name: 'Drone Photography', price: 400, category: 'Photography', sortOrder: 4 },
        { name: 'Photo Editing', price: 300, category: 'Other', sortOrder: 5 }
      ];
      
      await Service.insertMany(defaultServices);
      console.log('✅ Default services initialized successfully');
    } else {
      console.log('✅ Using existing services from database');
    }
  } catch (error) {
    console.error('❌ Error initializing services:', error.message);
    console.error('❌ The application will continue but may not have default services');
  }
}

// Initialize CRM data (idempotent): templates, clients from quote names, undo auto-wrapped projects
async function initializeCrm() {
  try {
    if (mongoose.connection.readyState !== 1) {
      await new Promise((resolve, reject) => {
        mongoose.connection.once('connected', resolve);
        mongoose.connection.once('error', reject);
        setTimeout(() => reject(new Error('Database connection timeout')), 10000);
      });
    }
    const {
      runCrmMigration,
      advanceProjectsFromBookedQuotes,
      seedContractTemplates,
      seedInquiryForms
    } = require('./lib/crm-models');
    await seedContractTemplates();
    await seedInquiryForms();
    await runCrmMigration(SavedQuote);
    await advanceProjectsFromBookedQuotes(SavedQuote);
  } catch (error) {
    console.error('❌ CRM initialization error:', error.message);
  }
}

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  initializeServices();
  initializeCrm();

  const { warmupChromium, useServerlessChromium } = require('./lib/pdf-generator');
  if (useServerlessChromium()) {
    warmupChromium().catch((err) => {
      console.warn('PDF warmup error:', err.message);
    });
  }
});

// User Schema (for quote creators - original)
const userSchema = new mongoose.Schema({
  name: { type: String, required: true, unique: true }
}, { timestamps: true });

const User = mongoose.model('User', userSchema, 'users');

// LumQuoteUser Schema (synced from LumDash SSO)
const lumQuoteUserSchema = new mongoose.Schema({
  lumDashId: { type: String, required: true, unique: true }, // User ID from LumDash
  name: { type: String, required: true },
  firstName: { type: String, default: '' },
  lastName: { type: String, default: '' },
  email: { type: String, default: '', lowercase: true },
  role: { type: String, enum: ['admin', 'user'], default: 'user' },
  profileImagePath: { type: String, default: null },
  profileImageUrl: { type: String, default: null },
  cloudinaryPublicId: { type: String, default: null },
  lastLogin: { type: Date, default: Date.now },
  leadAssignHiddenUserIds: { type: [String], default: [] },
  leadsLastSeenAt: { type: Date, default: null }
}, { timestamps: true });

const LumQuoteUser = mongoose.model('LumQuoteUser', lumQuoteUserSchema, 'lumQuoteUsers');

const PROFILE_UPLOAD_DIR = path.join(__dirname, 'uploads', 'profiles');
const PROFILE_IMAGE_MAX_BYTES = 1.5 * 1024 * 1024;
const CLOUDINARY_PROFILE_FOLDER = process.env.CLOUDINARY_PROFILE_FOLDER || 'lumquote/profile-photos';
// LumDash MONGO_URI has no db name → Mongoose uses "test". LumQuote uses LumetryMedia.
const LUMDASH_DB_NAME = process.env.LUMDASH_DB_NAME || 'test';

if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
  });
}

function isCloudinaryConfigured() {
  return Boolean(
    process.env.CLOUDINARY_URL ||
    (process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET)
  );
}

function cloudinaryAvatarUrl(publicId) {
  if (!publicId || !isCloudinaryConfigured()) return null;
  return cloudinary.url(publicId, {
    secure: true,
    width: 256,
    height: 256,
    crop: 'fill',
    gravity: 'auto'
  });
}

function extractCloudinaryPublicId(value) {
  if (!value || typeof value !== 'string') return null;
  if (!value.includes('cloudinary.com')) return null;
  const match = value.match(/\/upload\/(?:v\d+\/)?(.+?)(?:\.[a-zA-Z0-9]+)?$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function extractProfileImageFromDoc(doc) {
  if (!doc) return null;

  // LumDash User schema: profilePhoto (secure_url) + profilePhotoPublicId
  if (typeof doc.profilePhoto === 'string' && /^https?:\/\//i.test(doc.profilePhoto)) {
    return {
      url: doc.profilePhoto,
      publicId: doc.profilePhotoPublicId || extractCloudinaryPublicId(doc.profilePhoto)
    };
  }
  if (typeof doc.profilePhotoPublicId === 'string' && doc.profilePhotoPublicId.trim()) {
    const publicId = doc.profilePhotoPublicId.trim();
    const url = cloudinaryAvatarUrl(publicId);
    if (url) {
      return { url, publicId };
    }
  }

  const urlCandidates = [
    doc.profileImageUrl,
    doc.profileImage,
    doc.profilePicture,
    doc.avatar,
    doc.avatarUrl,
    doc.photoUrl,
    doc.profile_img,
    doc.image?.url,
    doc.image?.secure_url,
    doc.profileImage?.url,
    doc.profileImage?.secure_url
  ];

  for (const candidate of urlCandidates) {
    if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate)) {
      return {
        url: candidate,
        publicId: extractCloudinaryPublicId(candidate)
      };
    }
  }

  const publicIdCandidates = [
    doc.cloudinaryPublicId,
    doc.cloudinary_id,
    doc.profileImageId,
    doc.profileImgId,
    doc.image?.publicId,
    doc.image?.public_id,
    doc.profileImage?.publicId,
    doc.profileImage?.public_id
  ];

  for (const publicId of publicIdCandidates) {
    if (typeof publicId === 'string' && publicId.trim()) {
      const url = cloudinaryAvatarUrl(publicId.trim());
      if (url) {
        return { url, publicId: publicId.trim() };
      }
    }
  }

  return null;
}

async function findLumDashUserRecord(lumDashId, userName, userEmail) {
  if (mongoose.connection.readyState !== 1) return null;

  const collection = mongoose.connection.getClient().db(LUMDASH_DB_NAME).collection('users');
  const queries = [];

  if (lumDashId && mongoose.Types.ObjectId.isValid(String(lumDashId))) {
    queries.push({ _id: new mongoose.Types.ObjectId(String(lumDashId)) });
  }
  if (userEmail) {
    queries.push({ email: userEmail.toLowerCase() });
  }
  if (userName) {
    queries.push({ fullName: userName }, { name: userName });
  }

  for (const query of queries) {
    const doc = await collection.findOne(
      query,
      { projection: { fullName: 1, email: 1, profilePhoto: 1, profilePhotoPublicId: 1 } }
    );
    if (doc) return doc;
  }

  return null;
}

async function syncProfileImageFromLumDash(record, lumDashId, userName, userEmail) {
  if (!record || record.profileImageUrl || record.cloudinaryPublicId) {
    return false;
  }

  try {
    const lumDashUser = await findLumDashUserRecord(lumDashId, userName, userEmail);
    const profile = extractProfileImageFromDoc(lumDashUser);
    if (!profile?.url) {
      if (!lumDashUser) {
        console.log(`ℹ️ No LumDash user in db "${LUMDASH_DB_NAME}" for profile sync (${userName || userEmail || lumDashId})`);
      }
      return false;
    }

    record.profileImageUrl = profile.url;
    record.cloudinaryPublicId = profile.publicId || null;
    await record.save();
    console.log('✅ Synced Cloudinary profile photo for:', record.name);
    return true;
  } catch (error) {
    console.warn('Could not sync profile photo from LumDash:', error.message);
    return false;
  }
}

async function uploadProfileImageToCloudinary(parsed, record) {
  if (!isCloudinaryConfigured()) {
    throw new Error('Cloudinary is not configured');
  }

  const mimeMap = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp'
  };
  const mime = mimeMap[parsed.ext] || 'image/jpeg';

  return cloudinary.uploader.upload(
    `data:${mime};base64,${parsed.buffer.toString('base64')}`,
    {
      folder: CLOUDINARY_PROFILE_FOLDER,
      public_id: `lumquote-${record._id}`,
      overwrite: true,
      invalidate: true,
      resource_type: 'image'
    }
  );
}

async function deleteCloudinaryProfileImage(record) {
  if (!record?.cloudinaryPublicId || !isCloudinaryConfigured()) return;
  try {
    await cloudinary.uploader.destroy(record.cloudinaryPublicId, { invalidate: true });
  } catch (err) {
    console.warn('Could not delete Cloudinary profile image:', err.message);
  }
}

async function clearStoredProfileImage(record) {
  await deleteCloudinaryProfileImage(record);
  await deleteProfileImageFile(record.profileImagePath);
  record.profileImagePath = null;
  record.profileImageUrl = null;
  record.cloudinaryPublicId = null;
}

function ensureProfileUploadDir() {
  fs.mkdirSync(PROFILE_UPLOAD_DIR, { recursive: true });
}

function splitNameParts(fullName) {
  const parts = (fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return { firstName: '', lastName: '' };
  }
  if (parts.length === 1) {
    return { firstName: parts[0], lastName: '' };
  }
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' ')
  };
}

function getInitialsFromName(name, firstName, lastName) {
  const first = (firstName || '').trim();
  const last = (lastName || '').trim();
  if (first && last) {
    return (first.charAt(0) + last.charAt(0)).toUpperCase();
  }
  const parts = (name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
  return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
}

function applyNamePartsToUser(user, fullName) {
  const { firstName, lastName } = splitNameParts(fullName);
  user.name = fullName || user.name;
  if (!user.firstName && firstName) user.firstName = firstName;
  if (!user.lastName && lastName) user.lastName = lastName;
  if (!user.firstName && !user.lastName && fullName) {
    const split = splitNameParts(fullName);
    user.firstName = split.firstName;
    user.lastName = split.lastName;
  }
}

function resolveProfileImageUrl(record) {
  if (!record) return null;
  if (record.profileImageUrl) return record.profileImageUrl;
  if (record.cloudinaryPublicId) return cloudinaryAvatarUrl(record.cloudinaryPublicId);
  if (record.profileImagePath) {
    const id = record._id ? record._id.toString() : record.id;
    return id ? `/api/profile-image/${id}` : null;
  }
  return null;
}

function buildClientUser(record) {
  const id = record._id ? record._id.toString() : record.id;
  return {
    id,
    lumDashId: record.lumDashId,
    name: record.name,
    firstName: record.firstName || '',
    lastName: record.lastName || '',
    email: record.email || '',
    role: record.role || 'user',
    leadAssignHiddenUserIds: Array.isArray(record.leadAssignHiddenUserIds) ? record.leadAssignHiddenUserIds.map(String) : [],
    profileImageUrl: resolveProfileImageUrl(record),
    initials: getInitialsFromName(record.name, record.firstName, record.lastName)
  };
}

async function resolveLumQuoteUserFromToken(jwtUser) {
  const lumDashId = jwtUser.id || jwtUser.userId || jwtUser._id;
  if (lumDashId) {
    const byDash = await LumQuoteUser.findOne({ lumDashId: String(lumDashId) });
    if (byDash) return byDash;
  }
  const name = jwtUser.fullName || jwtUser.name;
  if (name) {
    return LumQuoteUser.findOne({ name });
  }
  return null;
}

function parseProfileImageDataUrl(dataUrl) {
  const match = /^data:(image\/(?:jpeg|jpg|png|gif|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl || '');
  if (!match) return null;
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > PROFILE_IMAGE_MAX_BYTES) {
    return { error: 'Image must be 1.5 MB or smaller' };
  }
  const extMap = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp'
  };
  return { buffer, ext: extMap[match[1].toLowerCase()] || 'jpg' };
}

async function deleteProfileImageFile(imagePath) {
  if (!imagePath) return;
  const absolute = path.isAbsolute(imagePath)
    ? imagePath
    : path.join(__dirname, imagePath);
  try {
    await fs.promises.unlink(absolute);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('Could not delete profile image:', err.message);
    }
  }
}

// Saved Quote Schema
const savedQuoteSchema = new mongoose.Schema({
  name: { type: String, required: true, unique: true },
  quoteData: { type: Object, required: true },
  clientName: { type: String, default: null },
  clientCompany: { type: String, default: null },
  location: { type: String, default: null },
  city: { type: String, default: null },
  state: { type: String, default: null },
  leadSource: { type: String, default: null },
  archived: { type: Boolean, default: false },
  booked: { type: Boolean, default: false },
  project: { type: mongoose.Schema.Types.ObjectId, ref: 'CrmProject', default: null },
  lead: { type: mongoose.Schema.Types.ObjectId, ref: 'InquiryLead', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  sharedWith: [{
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'LumQuoteUser' },
    accessLevel: { type: String, enum: ['read', 'full'], default: 'read' },
    sharedAt: { type: Date, default: Date.now }
  }]
}, { timestamps: true });

const SavedQuote = mongoose.model('SavedQuote', savedQuoteSchema, 'savedQuotes');

const quoteTemplateSchema = new mongoose.Schema({
  name: { type: String, required: true, unique: true, trim: true },
  templateData: { type: Object, required: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
}, { timestamps: true });

const QuoteTemplate = mongoose.model('QuoteTemplate', quoteTemplateSchema, 'quoteTemplates');

function normalizeQuoteTemplateData(raw) {
  const days = Array.isArray(raw?.days) ? raw.days.map((day) => ({
    date: null,
    services: Array.isArray(day?.services) ? day.services : []
  })) : [];
  const hasServices = days.some((day) => day.services.length > 0);
  if (!hasServices) return null;
  return {
    days,
    discountPercentage: Number(raw?.discountPercentage) || 0,
    markups: Array.isArray(raw?.markups) ? raw.markups : []
  };
}

// ============================================
// CRM (projects, clients, contracts, invoices)
// ============================================
const registerCrmRoutes = require('./lib/crm-routes');
registerCrmRoutes(app, {
  requireAuth,
  requireApiAuth,
  SavedQuote,
  Service,
  getOrCreateUserRecord: (userName) => getOrCreateUserRecord(userName),
  generateQuoteHTML
});
setInterval(() => {
  registerCrmRoutes.runPaymentReminders();
}, 60 * 60 * 1000);
setTimeout(() => {
  registerCrmRoutes.runPaymentReminders();
}, 20000);

// User management endpoints
app.get('/api/users', async (req, res) => {
  try {
    const users = await User.find().sort({ name: 1 });
    res.json(users);
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

app.post('/api/users', async (req, res) => {
  try {
    const { name } = req.body;
    
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'User name is required' });
    }

    const existingUser = await User.findOne({ name: name.trim() });
    if (existingUser) {
      return res.status(409).json({ error: 'User name already exists' });
    }

    const user = new User({ name: name.trim() });
    await user.save();
    res.status(201).json(user);
  } catch (error) {
    console.error('Error creating user:', error);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

app.put('/api/users/:id', async (req, res) => {
  try {
    const { name } = req.body;
    
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'User name is required' });
    }

    const existingUser = await User.findOne({ name: name.trim(), _id: { $ne: req.params.id } });
    if (existingUser) {
      return res.status(409).json({ error: 'User name already exists' });
    }

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { name: name.trim() },
      { new: true }
    );

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json(user);
  } catch (error) {
    console.error('Error updating user:', error);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

app.delete('/api/users/:id', async (req, res) => {
  try {
    const user = await User.findByIdAndDelete(req.params.id);
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ success: true, message: 'User deleted successfully' });
  } catch (error) {
    console.error('Error deleting user:', error);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// Save quote endpoint
// Helper function to get or create User record for logged-in user
async function getOrCreateUserRecord(userName) {
  if (!userName) return null;
  
  let userRecord = await User.findOne({ name: userName });
  
  if (!userRecord) {
    // Create a new User record for this LumDash user
    userRecord = new User({ name: userName });
    await userRecord.save();
    console.log('✅ Created User record for:', userName);
  }
  
  return userRecord;
}

// Save quote endpoint (auto-assigns createdBy from logged-in user)
app.post('/api/save-quote', requireApiAuth, async (req, res) => {
  try {
    const { name, quoteData, clientName, clientCompany, location, city, state, leadSource, booked, projectId, leadId, replaceQuoteName } = req.body;
    const user = req.user;
    
    if (!name || !quoteData) {
      return res.status(400).json({ error: 'Name and quote data are required' });
    }

    const { prepareLeadAttach, commitLeadLink, markLeadConverted, composePlace } = require('./lib/crm-models');
    const place = composePlace({ city, state, location });
    let leadToLink = null;
    if (leadId) {
      try {
        const actor = await resolveLumQuoteUserFromToken(user);
        leadToLink = await prepareLeadAttach({
          leadId,
          quoteId: null,
          replaceQuoteName: replaceQuoteName || null,
          isAdmin: user.role === 'admin',
          lumQuoteUserId: actor?._id || null
        });
      } catch (error) {
        return res.status(error.statusCode || 400).json({ error: error.message || 'Could not link this lead' });
      }
    }

    // Check if quote with this name already exists
    const existingQuote = await SavedQuote.findOne({ name });
    
    if (existingQuote) {
      return res.status(409).json({ 
        error: 'Quote name already exists',
        existingQuote: {
          name: existingQuote.name,
          createdAt: existingQuote.createdAt,
          updatedAt: existingQuote.updatedAt
        }
      });
    }
    
    // Auto-assign createdBy from logged-in user
    const userName = user.name || user.fullName;
    const userRecord = await getOrCreateUserRecord(userName);

    // Save new quote
    const savedQuote = new SavedQuote({
      name,
      quoteData,
      clientName: clientName || null,
      clientCompany: clientCompany || null,
      location: place.location,
      city: place.city,
      state: place.state,
      leadSource: leadSource || null,
      booked: booked || false,
      project: projectId || null,
      createdBy: userRecord?._id || null
    });

    const result = await savedQuote.save();

    if (leadToLink) {
      await commitLeadLink(leadToLink, result, user.name || user.fullName || '');
    }
    if (result.project) {
      await markLeadConverted(result);
    }

    if (result.project) {
      const { Project, syncProjectDatesFromQuotes } = require('./lib/crm-models');
      const project = await Project.findById(result.project);
      const linkedQuotes = await SavedQuote.find({ project: result.project }, { quoteData: 1 });
      await syncProjectDatesFromQuotes(project, linkedQuotes);
      require('./lib/google-calendar').scheduleProjectSync(result.project);
    }

    res.json({ success: true, id: result._id, createdBy: userRecord?.name });
  } catch (error) {
    console.error('Error saving quote:', error);
    res.status(500).json({ error: 'Failed to save quote' });
  }
});

// Overwrite existing quote endpoint
// Overwrite existing quote (with access control)
app.post('/api/overwrite-quote', requireApiAuth, async (req, res) => {
  try {
    const { name, quoteData, clientName, clientCompany, location, city, state, leadSource, booked, projectId, leadId } = req.body;
    const user = req.user;
    
    if (!name || !quoteData) {
      return res.status(400).json({ error: 'Name and quote data are required' });
    }
    
    // Find existing quote and check access
    const existingQuote = await SavedQuote.findOne({ name }).populate('createdBy', 'name');
    
    if (!existingQuote) {
      return res.status(404).json({ error: 'Quote not found' });
    }
    
    // Check access - need full access to edit
    const accessLevel = await canAccessQuote(user, existingQuote, true);
    if (!accessLevel || accessLevel === 'read') {
      return res.status(403).json({ error: 'You do not have permission to edit this quote' });
    }

    const { prepareLeadAttach, commitLeadLink, markLeadConverted, composePlace } = require('./lib/crm-models');
    const place = composePlace({ city, state, location });
    let leadToLink = null;
    if (leadId) {
      try {
        const actor = await resolveLumQuoteUserFromToken(user);
        leadToLink = await prepareLeadAttach({
          leadId,
          quoteId: existingQuote._id,
          isAdmin: user.role === 'admin',
          lumQuoteUserId: actor?._id || null
        });
      } catch (error) {
        return res.status(error.statusCode || 400).json({ error: error.message || 'Could not link this lead' });
      }
    }

    const previousProjectId = existingQuote.project ? String(existingQuote.project) : null;

    // Update the quote but keep the original createdBy
    const updateFields = {
      quoteData,
      clientName: clientName || null,
      clientCompany: clientCompany || null,
      location: place.location,
      city: place.city,
      state: place.state,
      leadSource: leadSource || null
      // Don't update createdBy - keep original owner
    };
    // Quote-level booked is retired; only touch the field if explicitly sent
    if (booked !== undefined) {
      updateFields.booked = !!booked;
    }
    if (projectId !== undefined) {
      updateFields.project = projectId || null;
    }
    const result = await SavedQuote.findOneAndUpdate(
      { name },
      updateFields,
      { new: true }
    );

    if (leadToLink && result) {
      await commitLeadLink(leadToLink, result, user.name || user.fullName || '');
    }
    if (result?.project) {
      await markLeadConverted(result);
    }

    const { Project, syncProjectDatesFromQuotes } = require('./lib/crm-models');
    const nextProjectId = result?.project ? String(result.project) : null;
    const projectIdsToSync = new Set([previousProjectId, nextProjectId].filter(Boolean));
    for (const id of projectIdsToSync) {
      const project = await Project.findById(id);
      const linkedQuotes = await SavedQuote.find({ project: id }, { quoteData: 1 });
      await syncProjectDatesFromQuotes(project, linkedQuotes);
      require('./lib/google-calendar').scheduleProjectSync(id);
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Error overwriting quote:', error);
    res.status(500).json({ error: 'Failed to overwrite quote' });
  }
});

// Get all saved quotes endpoint
// Helper function to check if user can access a quote
// Returns: false (no access), 'read' (read-only), 'full' (full access), or true (owner/admin)
function shareUserId(entry) {
  if (!entry?.user) return '';
  return String(entry.user._id || entry.user);
}

async function inheritProjectAccess(user, quote, returnAccessLevel, cache) {
  const projectId = quote.project && (quote.project._id || quote.project);
  if (!projectId) return false;
  const key = String(projectId);
  if (cache && cache.has(key)) {
    const cached = cache.get(key);
    return cached ? (returnAccessLevel ? cached : true) : false;
  }
  const { canAccessProject, loadProjectForAccess } = require('./lib/crm-access');
  const project = await loadProjectForAccess(projectId);
  const projectAccess = project ? await canAccessProject(user, project, true) : false;
  if (cache) cache.set(key, projectAccess);
  return projectAccess ? (returnAccessLevel ? projectAccess : true) : false;
}

async function shareLinkedProject(quote, userId, accessLevel) {
  const projectId = quote.project && (quote.project._id || quote.project);
  if (!projectId) return false;
  const { Project } = require('./lib/crm-models');
  const project = await Project.findById(projectId);
  if (!project) return false;
  const existing = (project.sharedWith || []).find((entry) => shareUserId(entry) === String(userId));
  if (existing) {
    existing.accessLevel = accessLevel || existing.accessLevel || 'read';
  } else {
    project.sharedWith = project.sharedWith || [];
    project.sharedWith.push({
      user: userId,
      accessLevel: accessLevel || 'read',
      sharedAt: new Date()
    });
  }
  await project.save();
  return true;
}

async function canAccessQuote(user, quote, returnAccessLevel = false, projectAccessCache = null) {
  // Admins can access all quotes
  if (user.role === 'admin') return returnAccessLevel ? 'full' : true;
  
  // Check if user is the owner
  if (quote.createdBy) {
    const createdByName = quote.createdBy.name || quote.createdBy;
    if (user.name === createdByName || user.fullName === createdByName) {
      return returnAccessLevel ? 'full' : true;
    }
  }
  
  // Check if quote is shared with this user
  if (quote.sharedWith && quote.sharedWith.length > 0) {
    // Find user's LumQuoteUser record
    const lumQuoteUser = await LumQuoteUser.findOne({ 
      $or: [{ name: user.name }, { name: user.fullName }] 
    });
    
    if (lumQuoteUser) {
      const shareEntry = quote.sharedWith.find(s => 
        shareUserId(s) === lumQuoteUser._id.toString()
      );
      
      if (shareEntry) {
        return returnAccessLevel ? shareEntry.accessLevel : true;
      }
    }
  }

  const inherited = await inheritProjectAccess(user, quote, returnAccessLevel, projectAccessCache);
  if (inherited) return inherited;
  
  return false;
}

// Get all saved quotes (filtered by role, includes shared quotes)
app.get('/api/saved-quotes', requireApiAuth, async (req, res) => {
  try {
    const user = req.user;
    const isAdmin = user.role === 'admin';
    
    // Pagination parameters
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const skip = (page - 1) * limit;
    
    // Filter and sort parameters from query string
    const { archived, search, createdBy: createdByFilter, booked, sortBy, sortDirection, when } = req.query;

    const todayYmd = () => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    // Past = last service day before today. Upcoming = last day today/future, or undated.
    const quoteWhenClause = (whenFilter) => {
      if (whenFilter !== 'past' && whenFilter !== 'upcoming') return null;
      const today = todayYmd();
      const lastDay = {
        $max: {
          $map: {
            input: {
              $filter: {
                input: { $ifNull: ['$quoteData.days', []] },
                as: 'd',
                cond: {
                  $and: [
                    { $ne: ['$$d.date', null] },
                    { $ne: ['$$d.date', ''] }
                  ]
                }
              }
            },
            as: 'd',
            in: '$$d.date'
          }
        }
      };
      if (whenFilter === 'past') {
        return {
          $expr: {
            $and: [
              { $ne: [lastDay, null] },
              { $lt: [lastDay, today] }
            ]
          }
        };
      }
      return {
        $expr: {
          $or: [
            { $eq: [lastDay, null] },
            { $gte: [lastDay, today] }
          ]
        }
      };
    };
    
    let query = {};
    
    // If not admin, show quotes created by this user OR shared with this user
    if (!isAdmin) {
      // Find user records
      const userRecord = await User.findOne({ name: user.name || user.fullName });
      const lumQuoteUser = await LumQuoteUser.findOne({ 
        $or: [{ name: user.name }, { name: user.fullName }] 
      });
      
      const orConditions = [];
      
      // Quotes created by user
      if (userRecord) {
        orConditions.push({ createdBy: userRecord._id });
      }
      
      // Quotes shared with user
      if (lumQuoteUser) {
        orConditions.push({ 'sharedWith.user': lumQuoteUser._id });
      }

      const { getAccessibleProjectIds } = require('./lib/crm-access');
      const projectIds = await getAccessibleProjectIds(user);
      if (projectIds.length) {
        orConditions.push({ project: { $in: projectIds } });
      }
      
      if (orConditions.length === 0) {
        return res.json({ quotes: [], total: 0, page, limit, totalPages: 0 });
      }
      
      query.$or = orConditions;
    }
    
    // Apply archived filter
    // For archived=false, also include quotes where archived is undefined/null (older quotes)
    if (archived !== undefined) {
      if (archived === 'true') {
        query.archived = true;
      } else {
        // Show non-archived quotes: archived is false, null, or doesn't exist
        query.$and = query.$and || [];
        query.$and.push({
          $or: [
            { archived: false },
            { archived: null },
            { archived: { $exists: false } }
          ]
        });
      }
    }
    
    // Apply booked filter
    if (booked !== undefined && booked !== '') {
      query.booked = booked === 'true';
    }
    
    // Apply createdBy filter
    if (createdByFilter) {
      query.createdBy = createdByFilter;
    }
    
    // Apply search filter (searches name, clientName, location, quoteTitle)
    if (search) {
      const searchRegex = new RegExp(search, 'i');
      const searchConditions = [
        { name: searchRegex },
        { clientName: searchRegex },
        { clientCompany: searchRegex },
        { location: searchRegex },
        { 'quoteData.quoteTitle': searchRegex }
      ];
      
      if (query.$or) {
        // Combine with existing $or conditions using $and
        query.$and = [
          { $or: query.$or },
          { $or: searchConditions }
        ];
        delete query.$or;
      } else {
        query.$or = searchConditions;
      }
    }

    const whenClause = quoteWhenClause(when);
    if (whenClause) {
      query.$and = (query.$and || []).concat([whenClause]);
    }

    // A quote matches when any service day falls inside the range.
    const isYmd = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
    let dateFrom = isYmd(req.query.dateFrom) ? req.query.dateFrom : '';
    let dateTo = isYmd(req.query.dateTo) ? req.query.dateTo : '';
    if (dateFrom && dateTo && dateFrom > dateTo) {
      const swap = dateFrom;
      dateFrom = dateTo;
      dateTo = swap;
    }
    if (dateFrom || dateTo) {
      const dateBounds = {};
      if (dateFrom) dateBounds.$gte = dateFrom;
      if (dateTo) dateBounds.$lte = `${dateTo}\uffff`;
      query.$and = (query.$and || []).concat([{
        'quoteData.days': { $elemMatch: { date: dateBounds } }
      }]);
    }
    
    // Get total count for pagination
    const total = await SavedQuote.countDocuments(query);
    const totalPages = Math.ceil(total / limit);
    
    // Build sort object based on parameters
    let sortObj = { updatedAt: -1 }; // Default sort
    if (sortBy) {
      const direction = sortDirection === 'asc' ? 1 : -1;
      
      // Map frontend column names to database fields
      const sortFieldMap = {
        'name': 'name',
        'clientName': 'clientName',
        'location': 'location',
        'total': 'quoteData.total',
        'updatedAt': 'updatedAt',
        'createdAt': 'createdAt',
        'createdBy': 'createdBy.name',
        'startDate': 'quoteData.days.0.date', // First day's date
        'booked': 'booked'
      };
      
      const dbField = sortFieldMap[sortBy] || sortBy;
      sortObj = { [dbField]: direction };
    }
    
    const quotes = await SavedQuote.find(query, {
      name: 1,
      clientName: 1,
      clientCompany: 1,
      location: 1,
      city: 1,
      state: 1,
      leadSource: 1,
      archived: 1,
      booked: 1,
      project: 1,
      createdBy: 1,
      sharedWith: 1,
      createdAt: 1,
      updatedAt: 1,
      'quoteData.total': 1,
      'quoteData.days': 1,
      'quoteData.quoteTitle': 1
    })
    .populate('createdBy', 'name')
    .populate('sharedWith.user', 'name')
    .sort(sortObj)
    .skip(skip)
    .limit(limit);
    
    // Add access level info for each quote
    const projectAccessCache = new Map();
    const quotesWithAccess = await Promise.all(quotes.map(async (quote) => {
      const quoteObj = quote.toObject();
      const accessLevel = await canAccessQuote(user, quote, true, projectAccessCache);
      quoteObj.accessLevel = accessLevel;
      quoteObj.isOwner = quote.createdBy && (quote.createdBy.name === user.name || quote.createdBy.name === user.fullName);
      return quoteObj;
    }));

    res.json({
      quotes: quotesWithAccess,
      total,
      page,
      limit,
      totalPages
    });
  } catch (error) {
    console.error('Error fetching saved quotes:', error);
    res.status(500).json({ error: 'Failed to fetch saved quotes' });
  }
});

// Load specific quote endpoint (with access control)
app.get('/api/quote-templates', requireApiAuth, async (req, res) => {
  try {
    const templates = await QuoteTemplate.find().sort({ name: 1 });
    res.json(templates.map((template) => {
      const days = template.templateData?.days || [];
      const serviceCount = days.reduce((sum, day) => sum + (day.services?.length || 0), 0);
      return {
        _id: template._id,
        name: template.name,
        updatedAt: template.updatedAt,
        createdAt: template.createdAt,
        dayCount: days.length,
        serviceCount,
        discountPercentage: template.templateData?.discountPercentage || 0,
        templateData: template.templateData
      };
    }));
  } catch (error) {
    console.error('Error listing quote templates:', error);
    res.status(500).json({ error: 'Failed to load templates' });
  }
});

app.post('/api/quote-templates', requireApiAuth, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Template name is required' });
    if (name.length > 120) return res.status(400).json({ error: 'Template name must be 120 characters or fewer' });

    const templateData = normalizeQuoteTemplateData(req.body?.templateData);
    if (!templateData) {
      return res.status(400).json({ error: 'Add at least one service before saving a template.' });
    }

    const existing = await QuoteTemplate.findOne({ name });
    if (existing && !req.body?.overwrite) {
      return res.status(409).json({ error: 'A template with this name already exists' });
    }

    const userName = req.user?.name || req.user?.fullName;
    const userRecord = userName ? await getOrCreateUserRecord(userName) : null;

    if (existing) {
      existing.templateData = templateData;
      if (!existing.createdBy && userRecord) existing.createdBy = userRecord._id;
      await existing.save();
      return res.json({ success: true, template: existing });
    }

    const template = await QuoteTemplate.create({
      name,
      templateData,
      createdBy: userRecord?._id || null
    });
    res.status(201).json({ success: true, template });
  } catch (error) {
    console.error('Error saving quote template:', error);
    res.status(500).json({ error: 'Failed to save template' });
  }
});

app.delete('/api/quote-templates/:id', requireApiAuth, async (req, res) => {
  try {
    const template = await QuoteTemplate.findByIdAndDelete(req.params.id);
    if (!template) return res.status(404).json({ error: 'Template not found' });
    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting quote template:', error);
    res.status(500).json({ error: 'Failed to delete template' });
  }
});

app.get('/api/load-quote/:name', requireApiAuth, async (req, res) => {
  try {
    const { name } = req.params;
    const user = req.user;
    
    const quote = await SavedQuote.findOne({ name })
      .populate('createdBy', 'name')
      .populate('sharedWith.user', 'name');
    
    if (!quote) {
      return res.status(404).json({ error: 'Quote not found' });
    }
    
    // Check access and get access level
    const accessLevel = await canAccessQuote(user, quote, true);
    if (!accessLevel) {
      return res.status(403).json({ error: 'You do not have permission to access this quote' });
    }
    
    // Add access info to response
    const quoteObj = quote.toObject();
    quoteObj.accessLevel = accessLevel;
    quoteObj.isOwner = quote.createdBy && (quote.createdBy.name === user.name || quote.createdBy.name === user.fullName);

    res.json(quoteObj);
  } catch (error) {
    console.error('Error loading quote:', error);
    res.status(500).json({ error: 'Failed to load quote' });
  }
});

// Update quote metadata endpoint (with access control)
app.put('/api/update-quote-metadata/:name', requireApiAuth, async (req, res) => {
  try {
    const { name } = req.params;
    const { newName, clientName, clientCompany, location, city, state, createdBy, booked } = req.body;
    const user = req.user;
    
    if (!newName) {
      return res.status(400).json({ error: 'New name is required' });
    }

    // Check if the quote exists
    const existingQuote = await SavedQuote.findOne({ name }).populate('createdBy', 'name');
    if (!existingQuote) {
      return res.status(404).json({ error: 'Quote not found' });
    }
    
    // Check access - need full access to edit
    const accessLevel = await canAccessQuote(user, existingQuote, true);
    if (!accessLevel || accessLevel === 'read') {
      return res.status(403).json({ error: 'You do not have permission to edit this quote' });
    }

    // If name is changing, check if new name already exists
    if (name !== newName) {
      const nameConflict = await SavedQuote.findOne({ name: newName });
      if (nameConflict) {
        return res.status(409).json({ error: 'A quote with this name already exists' });
      }
    }

    // Build update object with only provided fields
    const updateFields = { name: newName };
    
    if (clientName !== undefined) {
      updateFields.clientName = clientName || null;
    }
    if (clientCompany !== undefined) {
      updateFields.clientCompany = clientCompany || null;
    }
    if (city !== undefined || state !== undefined || location !== undefined) {
      const { composePlace } = require('./lib/crm-models');
      const place = composePlace({ city, state, location });
      updateFields.location = place.location;
      updateFields.city = place.city;
      updateFields.state = place.state;
    }
    if (createdBy !== undefined) {
      updateFields.createdBy = createdBy || null;
    }
    if (booked !== undefined) {
      updateFields.booked = booked || false;
    }

    // Update the quote metadata
    const result = await SavedQuote.findOneAndUpdate(
      { name },
      updateFields,
      { new: true }
    );

    res.json({ success: true, quote: result });
  } catch (error) {
    console.error('Error updating quote metadata:', error);
    res.status(500).json({ error: 'Failed to update quote' });
  }
});

// Delete saved quote endpoint (with access control)
app.delete('/api/saved-quotes/:name', requireApiAuth, async (req, res) => {
  try {
    const { name } = req.params;
    const user = req.user;
    
    // Find the quote first to check access
    const quote = await SavedQuote.findOne({ name }).populate('createdBy', 'name');
    
    if (!quote) {
      return res.status(404).json({ error: 'Quote not found' });
    }
    
    // Only owner or admin can delete (not shared users)
    const isOwner = quote.createdBy && (quote.createdBy.name === user.name || quote.createdBy.name === user.fullName);
    if (user.role !== 'admin' && !isOwner) {
      return res.status(403).json({ error: 'Only the owner can delete this quote' });
    }
    
    await SavedQuote.findOneAndDelete({ name });

    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting quote:', error);
    res.status(500).json({ error: 'Failed to delete quote' });
  }
});

// Archive/Unarchive quote endpoint
// Archive/Unarchive quote endpoint (with access control)
app.post('/api/archive-quote/:name', requireApiAuth, async (req, res) => {
  try {
    const { name } = req.params;
    const { archived } = req.body;
    const user = req.user;
    
    console.log('📦 Archive request received:', {
      name,
      archived,
      decodedName: decodeURIComponent(name)
    });
    
    if (typeof archived !== 'boolean') {
      return res.status(400).json({ error: 'Archived status must be a boolean' });
    }
    
    // Find the quote first to check access
    const quote = await SavedQuote.findOne({ name }).populate('createdBy', 'name');
    
    if (!quote) {
      console.error('❌ Quote not found with name:', name);
      return res.status(404).json({ error: 'Quote not found' });
    }
    
    // Check access - need full access to archive
    const accessLevel = await canAccessQuote(user, quote, true);
    if (!accessLevel || accessLevel === 'read') {
      return res.status(403).json({ error: 'You do not have permission to archive this quote' });
    }

    const result = await SavedQuote.findOneAndUpdate(
      { name },
      { archived },
      { new: true }
    );

    console.log('✅ Quote archived successfully:', result.name, 'archived:', result.archived);
    res.json({ success: true, archived: result.archived });
  } catch (error) {
    console.error('Error archiving/unarchiving quote:', error);
    res.status(500).json({ error: 'Failed to update quote archive status' });
  }
});

// Get previous quote clients (name + company) for the save-quote picker
app.get('/api/quote-clients', requireApiAuth, async (req, res) => {
  try {
    const quotes = await SavedQuote.find(
      {
        $or: [
          { clientName: { $nin: [null, ''] } },
          { clientCompany: { $nin: [null, ''] } }
        ]
      },
      { clientName: 1, clientCompany: 1 }
    );

    const seen = new Set();
    const clients = [];
    quotes.forEach((quote) => {
      const name = (quote.clientName || '').trim();
      const company = (quote.clientCompany || '').trim();
      if (!name && !company) return;
      const key = `${name.toLowerCase()}|${company.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      clients.push({ name, company });
    });

    clients.sort((a, b) =>
      (a.name || a.company).localeCompare(b.name || b.company, undefined, { sensitivity: 'base' })
    );
    res.json(clients);
  } catch (error) {
    console.error('Error fetching quote clients:', error);
    res.status(500).json({ error: 'Failed to fetch client names' });
  }
});

// Get all unique client names endpoint
app.get('/api/clients', async (req, res) => {
  try {
    const clients = await SavedQuote.distinct('clientName', { 
      clientName: { $ne: null, $ne: '' } 
    });
    
    // Sort alphabetically and filter out any null/empty values
    const sortedClients = clients
      .filter(client => client && client.trim())
      .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    
    res.json(sortedClients);
  } catch (error) {
    console.error('Error fetching clients:', error);
    res.status(500).json({ error: 'Failed to fetch client names' });
  }
});

// Update service order endpoint
app.post('/api/services/reorder', async (req, res) => {
  try {
    const { serviceUpdates } = req.body;
    
    if (!Array.isArray(serviceUpdates) || serviceUpdates.length === 0) {
      return res.status(400).json({ error: 'Service updates array is required' });
    }
    
    // Update sortOrder for each service
    const updatePromises = serviceUpdates.map(update => 
      Service.findByIdAndUpdate(update.id, { sortOrder: update.sortOrder })
    );
    
    await Promise.all(updatePromises);
    
    res.json({ success: true });
  } catch (error) {
    console.error('Error updating service order:', error);
    res.status(500).json({ error: 'Failed to update service order' });
  }
});

// Calendar: one bar per project (+ orphan quotes with no project). Invoices never appear.
app.get('/api/calendar-events', requireApiAuth, async (req, res) => {
  try {
    const user = req.user;
    const isAdmin = user.role === 'admin';
    const { Project, Invoice } = require('./lib/crm-models');

    const quoteDateSpan = (quote) => {
      const days = quote.quoteData?.days || [];
      const dates = days
        .filter((day) => day.date)
        .map((day) => parseStoredDate(day.date))
        .filter((d) => d && !isNaN(d.getTime()))
        .sort((a, b) => a - b);
      if (!dates.length) return null;
      return { start: dates[0], end: dates[dates.length - 1] };
    };

    const ymdToDate = (ymd) => {
      if (!ymd || typeof ymd !== 'string') return null;
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd);
      if (!m) return null;
      return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    };

    const {
      buildProjectAccessQuery,
      mergeAccessIntoQuery
    } = require('./lib/crm-access');

    // Quotes: non-admins see owned or shared (orphan bars + linked quote date derivation)
    let quoteQuery = { archived: { $ne: true } };
    let skipQuotes = false;
    if (!isAdmin) {
      const userRecord = await User.findOne({ name: user.name || user.fullName });
      const lumQuoteUser = await LumQuoteUser.findOne({
        $or: [{ name: user.name }, { name: user.fullName }]
      });
      const orConditions = [];
      if (userRecord) orConditions.push({ createdBy: userRecord._id });
      if (lumQuoteUser) orConditions.push({ 'sharedWith.user': lumQuoteUser._id });
      if (orConditions.length === 0) {
        skipQuotes = true;
      } else {
        quoteQuery.$or = orConditions;
      }
    }

    let projectQuery = mergeAccessIntoQuery(
      { archived: { $ne: true } },
      await buildProjectAccessQuery(user)
    );
    const skipProjects = projectQuery._id === null;

    const [projects, quotes] = await Promise.all([
      skipProjects
        ? Promise.resolve([])
        : Project.find(projectQuery)
          .populate('client', 'name company')
          .select('name status startDate endDate client archived'),
      skipQuotes
        ? Promise.resolve([])
        : SavedQuote.find(quoteQuery, {
          name: 1,
          clientName: 1,
          clientCompany: 1,
          booked: 1,
          project: 1,
          createdBy: 1,
          createdAt: 1,
          updatedAt: 1,
          'quoteData.total': 1,
          'quoteData.days': 1,
          'quoteData.quoteTitle': 1
        })
    ]);

    const quotesByProject = new Map();
    const orphanQuotes = [];
    quotes.forEach((quote) => {
      if (quote.project) {
        const key = String(quote.project);
        if (!quotesByProject.has(key)) quotesByProject.set(key, []);
        quotesByProject.get(key).push(quote);
      } else {
        orphanQuotes.push(quote);
      }
    });

    const projectIds = projects.map((p) => p._id);
    const invoices = projectIds.length
      ? await Invoice.find(
        { project: { $in: projectIds }, status: { $ne: 'void' } },
        { project: 1, status: 1, total: 1, amountPaid: 1 }
      )
      : [];
    const invoiceByProject = new Map();
    invoices.forEach((inv) => {
      const key = String(inv.project);
      if (!invoiceByProject.has(key)) {
        invoiceByProject.set(key, { count: 0, totalInvoiced: 0, totalPaid: 0, outstanding: 0 });
      }
      const summary = invoiceByProject.get(key);
      summary.count += 1;
      summary.totalInvoiced += Number(inv.total) || 0;
      summary.totalPaid += Number(inv.amountPaid) || 0;
      if (inv.status === 'sent') summary.outstanding += 1;
    });

    const events = [];
    const confirmedStatuses = new Set(['booked', 'contract_signed', 'invoiced', 'paid', 'complete']);

    projects.forEach((project) => {
      const key = String(project._id);
      const linkedQuotes = quotesByProject.get(key) || [];

      let startDate = ymdToDate(project.startDate);
      let endDate = ymdToDate(project.endDate) || startDate;

      if (!startDate && !endDate) {
        const spans = linkedQuotes.map(quoteDateSpan).filter(Boolean);
        if (spans.length) {
          startDate = spans.reduce((min, s) => (s.start < min ? s.start : min), spans[0].start);
          endDate = spans.reduce((max, s) => (s.end > max ? s.end : max), spans[0].end);
        }
      }

      if (!startDate) return;
      if (!endDate) endDate = startDate;

      const client = project.client;
      const clientName = client
        ? formatClientLine(client.name, client.company)
        : formatClientLine(
          linkedQuotes.find((q) => q.clientName || q.clientCompany)?.clientName,
          linkedQuotes.find((q) => q.clientName || q.clientCompany)?.clientCompany
        ) || null;

      const invSummary = invoiceByProject.get(key) || {
        count: 0, totalInvoiced: 0, totalPaid: 0, outstanding: 0
      };

      events.push({
        id: `project-${project._id}`,
        title: project.name,
        start: formatDateForCalendar(startDate),
        end: formatDateForCalendar(endDate),
        extendedProps: {
          type: 'project',
          projectId: String(project._id),
          status: project.status || 'lead',
          confirmed: confirmedStatuses.has(project.status),
          clientName,
          quoteCount: linkedQuotes.length,
          invoiceCount: invSummary.count,
          invoiceOutstanding: invSummary.outstanding,
          totalInvoiced: invSummary.totalInvoiced,
          totalPaid: invSummary.totalPaid
        }
      });
    });

    orphanQuotes.forEach((quote) => {
      const span = quoteDateSpan(quote);
      if (!span) return;
      const days = quote.quoteData?.days || [];
      const totalServices = days.reduce((sum, day) => sum + (day.services?.length || 0), 0);

      events.push({
        id: `quote-${quote._id}`,
        title: quote.quoteData?.quoteTitle || quote.name,
        start: formatDateForCalendar(span.start),
        end: formatDateForCalendar(span.end),
        extendedProps: {
          type: 'quote',
          quoteName: quote.name,
          clientName: formatClientLine(quote.clientName, quote.clientCompany) || quote.clientName,
          total: quote.quoteData?.total,
          totalServices,
          dayCount: days.length,
          daysWithDates: days.filter((d) => d.date).length,
          booked: quote.booked || false,
          createdAt: quote.createdAt,
          updatedAt: quote.updatedAt
        }
      });
    });

    res.json(events);
  } catch (error) {
    console.error('Error fetching calendar events:', error);
    res.status(500).json({ error: 'Failed to fetch calendar events' });
  }
});

// Helper function to format date for calendar (YYYY-MM-DD)
function formatDateForCalendar(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// ============================================
// REPORTS ENDPOINTS
// ============================================

// Reports page route (admin only)
app.get('/reports', requireAuth, (req, res) => {
  // Check if user is admin
  if (req.user.role !== 'admin') {
    return res.redirect('/quotes');
  }
  res.sendFile(path.join(__dirname, 'public', 'reports.html'));
});

// Get report data with filters (admin only) — project + invoice ops dashboard (no quote totals)
app.get('/api/reports', requireApiAuth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }

    const { startDate, endDate } = req.query;
    const { Project, Invoice, PROJECT_STATUSES } = require('./lib/crm-models');

    const BOOKED_PLUS = new Set(['booked', 'contract_signed', 'invoiced', 'paid', 'complete']);
    const STATUS_LABELS = {
      lead: 'Lead',
      quoted: 'Quoted',
      booked: 'Booked',
      contract_signed: 'Contract Signed',
      invoiced: 'Invoiced',
      paid: 'Paid',
      complete: 'Complete'
    };

    const start = startDate ? new Date(startDate) : null;
    const end = endDate ? new Date(endDate) : null;
    if (end) end.setHours(23, 59, 59, 999);

    const inRange = (dateObj) => {
      if (!dateObj || Number.isNaN(dateObj.getTime())) return false;
      if (start && dateObj < start) return false;
      if (end && dateObj > end) return false;
      return true;
    };

    const parsePeriodDate = (value) => {
      if (!value) return null;
      if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value;
      }
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
        return parseStoredDate(value.slice(0, 10));
      }
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? null : d;
    };

    const projectPeriodDate = (project) =>
      parsePeriodDate(project.startDate)
      || parsePeriodDate(project.endDate)
      || parsePeriodDate(project.createdAt);

    const invoicePeriodDate = (invoice) =>
      parsePeriodDate(invoice.issueDate) || parsePeriodDate(invoice.createdAt);

    const [allProjects, allInvoices, allQuotes] = await Promise.all([
      Project.find({ archived: { $ne: true } }).populate('client', 'name company address'),
      Invoice.find({ status: { $ne: 'void' } }, {
        project: 1, total: 1, amountPaid: 1, issueDate: 1, createdAt: 1, status: 1
      }),
      SavedQuote.find(
        { archived: { $ne: true } },
        {
          leadSource: 1, project: 1, createdAt: 1, clientName: 1, clientCompany: 1,
          location: 1, booked: 1, 'quoteData.total': 1
        }
      )
    ]);

    const hasDateFilter = !!(start || end);
    const projects = hasDateFilter
      ? allProjects.filter((p) => inRange(projectPeriodDate(p)))
      : allProjects;
    const invoices = hasDateFilter
      ? allInvoices.filter((inv) => inRange(invoicePeriodDate(inv)))
      : allInvoices;

    const invoicedTotalByProject = new Map();
    allInvoices.forEach((inv) => {
      if (hasDateFilter && !inRange(invoicePeriodDate(inv))) return;
      const key = String(inv.project);
      invoicedTotalByProject.set(key, (invoicedTotalByProject.get(key) || 0) + (Number(inv.total) || 0));
    });

    const bookedPlusCount = projects.filter((p) => BOOKED_PLUS.has(p.status)).length;
    const totalProjects = projects.length;
    const invoiceCount = invoices.length;
    const invoicedTotal = invoices.reduce((sum, inv) => sum + (Number(inv.total) || 0), 0);
    const paidTotal = invoices.reduce((sum, inv) => sum + (Number(inv.amountPaid) || 0), 0);
    const outstandingTotal = Math.max(0, invoicedTotal - paidTotal);

    const pipelineByStatus = PROJECT_STATUSES.map((status) => {
      const statusProjects = projects.filter((p) => (p.status || 'lead') === status);
      const statusInvoiced = statusProjects.reduce(
        (sum, p) => sum + (invoicedTotalByProject.get(String(p._id)) || 0),
        0
      );
      return {
        status,
        label: STATUS_LABELS[status] || status,
        count: statusProjects.length,
        invoicedTotal: statusInvoiced
      };
    });

    const projectById = new Map(projects.map((p) => [String(p._id), p]));
    allProjects.forEach((p) => {
      if (!projectById.has(String(p._id))) projectById.set(String(p._id), p);
    });

    const paidByClient = {};
    const paidInvoiceCountByClient = {};
    invoices.forEach((inv) => {
      const project = projectById.get(String(inv.project));
      const name = project?.client?.name || 'Unknown';
      paidByClient[name] = (paidByClient[name] || 0) + (Number(inv.amountPaid) || 0);
      paidInvoiceCountByClient[name] = (paidInvoiceCountByClient[name] || 0) + 1;
    });
    const topClientsByPaid = Object.entries(paidByClient)
      .map(([name, total]) => ({ name, total, count: paidInvoiceCountByClient[name] || 0 }))
      .filter((row) => row.total > 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, 10);

    const projectsByClient = {};
    const invoicedByClient = {};
    projects.forEach((p) => {
      const name = p.client?.name || 'Unknown';
      projectsByClient[name] = (projectsByClient[name] || 0) + 1;
      invoicedByClient[name] = (invoicedByClient[name] || 0) + (invoicedTotalByProject.get(String(p._id)) || 0);
    });
    const topClientsByProjects = Object.entries(projectsByClient)
      .map(([name, count]) => ({ name, count, invoicedTotal: invoicedByClient[name] || 0 }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const cityCounts = {};
    const cityTotals = {};
    projects.forEach((p) => {
      const city = (p.client?.address?.city || '').trim() || 'Unknown';
      cityCounts[city] = (cityCounts[city] || 0) + 1;
      cityTotals[city] = (cityTotals[city] || 0) + (invoicedTotalByProject.get(String(p._id)) || 0);
    });
    const topCities = Object.entries(cityCounts)
      .map(([name, count]) => ({ name, count, total: cityTotals[name] || 0 }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const leadSourceBucket = (value) => {
      const raw = String(value || '').trim();
      if (!raw) return 'Not set';
      if (/^referral:/i.test(raw)) return 'Referral';
      if (/^other:/i.test(raw)) return 'Other';
      if (/^trade show \/ industry event:/i.test(raw)) return 'Trade Show / Industry Event';
      return raw;
    };

    const quoteTotal = (quote) => Number(quote.quoteData?.total) || 0;
    const quotesInPeriod = hasDateFilter
      ? allQuotes.filter((quote) => inRange(parsePeriodDate(quote.createdAt)))
      : allQuotes;

    const quoteLeadByProject = new Map();
    allQuotes.forEach((quote) => {
      if (!quote.project || !quote.leadSource) return;
      const id = String(quote.project);
      if (!quoteLeadByProject.has(id)) quoteLeadByProject.set(id, quote.leadSource);
    });

    const projectLeadMap = new Map();
    projects.forEach((project) => {
      const stored = project.leadSource || quoteLeadByProject.get(String(project._id)) || '';
      const name = leadSourceBucket(stored);
      if (!projectLeadMap.has(name)) {
        projectLeadMap.set(name, { name, count: 0, booked: 0, total: 0 });
      }
      const row = projectLeadMap.get(name);
      row.count += 1;
      if (BOOKED_PLUS.has(project.status)) row.booked += 1;
      row.total += invoicedTotalByProject.get(String(project._id)) || 0;
    });
    const projectLeadSources = [...projectLeadMap.values()]
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    const quoteLeadMap = new Map();
    quotesInPeriod.forEach((quote) => {
      const name = leadSourceBucket(quote.leadSource);
      if (!quoteLeadMap.has(name)) {
        quoteLeadMap.set(name, { name, count: 0, booked: 0, total: 0 });
      }
      const row = quoteLeadMap.get(name);
      row.count += 1;
      if (quote.booked) row.booked += 1;
      row.total += quoteTotal(quote);
    });
    const quoteLeadSources = [...quoteLeadMap.values()]
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    const bookedQuotes = quotesInPeriod.filter((quote) => quote.booked);
    const linkedQuotes = quotesInPeriod.filter((quote) => quote.project);
    const quotedTotal = quotesInPeriod.reduce((sum, quote) => sum + quoteTotal(quote), 0);
    const bookedQuoteTotal = bookedQuotes.reduce((sum, quote) => sum + quoteTotal(quote), 0);
    const openQuoteTotal = Math.max(0, quotedTotal - bookedQuoteTotal);
    const totalQuotes = quotesInPeriod.length;
    const bookedQuoteCount = bookedQuotes.length;

    const quotePipeline = [
      {
        status: 'open',
        label: 'Open',
        count: totalQuotes - bookedQuoteCount,
        total: openQuoteTotal
      },
      {
        status: 'booked',
        label: 'Booked',
        count: bookedQuoteCount,
        total: bookedQuoteTotal
      }
    ];

    const quotesByClient = {};
    const quotedByClient = {};
    quotesInPeriod.forEach((quote) => {
      const name = formatClientLine(quote.clientName, quote.clientCompany) || 'Unknown';
      quotesByClient[name] = (quotesByClient[name] || 0) + 1;
      quotedByClient[name] = (quotedByClient[name] || 0) + quoteTotal(quote);
    });
    const topClientsByQuoted = Object.entries(quotedByClient)
      .map(([name, total]) => ({ name, total, count: quotesByClient[name] || 0 }))
      .filter((row) => row.total > 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, 10);
    const topClientsByQuotes = Object.entries(quotesByClient)
      .map(([name, count]) => ({ name, count, total: quotedByClient[name] || 0 }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const locationCounts = {};
    const locationTotals = {};
    quotesInPeriod.forEach((quote) => {
      const location = (quote.location || '').trim() || 'Unknown';
      locationCounts[location] = (locationCounts[location] || 0) + 1;
      locationTotals[location] = (locationTotals[location] || 0) + quoteTotal(quote);
    });
    const topLocations = Object.entries(locationCounts)
      .map(([name, count]) => ({ name, count, total: locationTotals[name] || 0 }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    res.json({
      dateRange: {
        startDate: startDate || null,
        endDate: endDate || null
      },
      projects: {
        summary: {
          count: totalProjects,
          bookedCount: bookedPlusCount,
          conversionRate: totalProjects > 0
            ? ((bookedPlusCount / totalProjects) * 100).toFixed(1)
            : '0.0',
          thirdCount: invoiceCount,
          primaryTotal: invoicedTotal,
          secondaryTotal: paidTotal,
          tertiaryTotal: outstandingTotal
        },
        pipeline: pipelineByStatus.map((row) => ({
          status: row.status,
          label: row.label,
          count: row.count,
          total: row.invoicedTotal
        })),
        value: [
          { label: 'Invoiced', total: invoicedTotal },
          { label: 'Paid', total: paidTotal },
          { label: 'Outstanding', total: outstandingTotal }
        ],
        topClientsByValue: topClientsByPaid,
        topClientsByCount: topClientsByProjects.map((row) => ({
          name: row.name,
          count: row.count,
          total: row.invoicedTotal
        })),
        topPlaces: topCities,
        leadSources: projectLeadSources
      },
      quotes: {
        summary: {
          count: totalQuotes,
          bookedCount: bookedQuoteCount,
          conversionRate: totalQuotes > 0
            ? ((bookedQuoteCount / totalQuotes) * 100).toFixed(1)
            : '0.0',
          thirdCount: linkedQuotes.length,
          primaryTotal: quotedTotal,
          secondaryTotal: bookedQuoteTotal,
          tertiaryTotal: openQuoteTotal
        },
        pipeline: quotePipeline,
        value: [
          { label: 'Quoted', total: quotedTotal },
          { label: 'Booked', total: bookedQuoteTotal },
          { label: 'Open', total: openQuoteTotal }
        ],
        topClientsByValue: topClientsByQuoted,
        topClientsByCount: topClientsByQuotes,
        topPlaces: topLocations,
        leadSources: quoteLeadSources
      }
    });
  } catch (error) {
    console.error('Error generating reports:', error);
    res.status(500).json({ error: 'Failed to generate reports' });
  }
});

// ============================================
// LUMQUOTE USER ENDPOINTS
// ============================================

app.get('/api/me', requireApiAuth, async (req, res) => {
  try {
    const record = await resolveLumQuoteUserFromToken(req.user);
    if (record) {
      const lumDashId = req.user.id || req.user.userId || req.user._id;
      const userName = req.user.fullName || req.user.name || record.name;
      const userEmail = req.user.email || record.email;
      await syncProfileImageFromLumDash(record, lumDashId, userName, userEmail);
      return res.json({ success: true, user: buildClientUser(record) });
    }
    const name = req.user.fullName || req.user.name || 'User';
    res.json({
      success: true,
      user: {
        name,
        email: req.user.email || '',
        role: req.user.role || 'user',
        profileImageUrl: null,
        initials: getInitialsFromName(name)
      }
    });
  } catch (error) {
    console.error('Error loading current user:', error);
    res.status(500).json({ error: 'Failed to load user' });
  }
});

app.get('/api/profile-image/:userId', requireApiAuth, async (req, res) => {
  try {
    const record = await LumQuoteUser.findById(req.params.userId);
    if (!record?.profileImagePath) {
      return res.status(404).end();
    }
    const absolute = path.isAbsolute(record.profileImagePath)
      ? record.profileImagePath
      : path.join(__dirname, record.profileImagePath);
    if (!fs.existsSync(absolute)) {
      return res.status(404).end();
    }
    res.sendFile(absolute);
  } catch (error) {
    console.error('Error serving profile image:', error);
    res.status(500).end();
  }
});

app.put('/api/me/profile-image', requireApiAuth, express.json({ limit: '2mb' }), async (req, res) => {
  try {
    const record = await resolveLumQuoteUserFromToken(req.user);
    if (!record) {
      return res.status(404).json({ error: 'User profile not found' });
    }

    const parsed = parseProfileImageDataUrl(req.body?.imageData);
    if (!parsed) {
      return res.status(400).json({ error: 'Invalid image data' });
    }
    if (parsed.error) {
      return res.status(400).json({ error: parsed.error });
    }

    if (isCloudinaryConfigured()) {
      await clearStoredProfileImage(record);
      const uploadResult = await uploadProfileImageToCloudinary(parsed, record);
      record.profileImageUrl = uploadResult.secure_url;
      record.cloudinaryPublicId = uploadResult.public_id;
      record.profileImagePath = null;
    } else {
      ensureProfileUploadDir();
      await deleteProfileImageFile(record.profileImagePath);
      const filename = `${record._id}.${parsed.ext}`;
      const relativePath = path.join('uploads', 'profiles', filename);
      const absolutePath = path.join(__dirname, relativePath);
      await fs.promises.writeFile(absolutePath, parsed.buffer);
      record.profileImagePath = relativePath;
      record.profileImageUrl = null;
      record.cloudinaryPublicId = null;
    }

    await record.save();

    const user = buildClientUser(record);
    if (req.session?.user) {
      req.session.user = user;
    }

    res.json({ success: true, user });
  } catch (error) {
    console.error('Error saving profile image:', error);
    res.status(500).json({ error: 'Failed to save profile image' });
  }
});

app.delete('/api/me/profile-image', requireApiAuth, async (req, res) => {
  try {
    const record = await resolveLumQuoteUserFromToken(req.user);
    if (!record) {
      return res.status(404).json({ error: 'User profile not found' });
    }

    await clearStoredProfileImage(record);
    await record.save();

    const user = buildClientUser(record);
    if (req.session?.user) {
      req.session.user = user;
    }

    res.json({ success: true, user });
  } catch (error) {
    console.error('Error removing profile image:', error);
    res.status(500).json({ error: 'Failed to remove profile image' });
  }
});

// Get all LumQuote users (admin only)
app.get('/api/lumquote-users', requireApiAuth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }
    
    const users = await LumQuoteUser.find({}).sort({ name: 1 });
    res.json(users.map((user) => buildClientUser(user)));
  } catch (error) {
    console.error('Error fetching LumQuote users:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// Get all users for sharing (accessible by all logged-in users)
app.get('/api/shareable-users', requireApiAuth, async (req, res) => {
  try {
    const users = await LumQuoteUser.find({}).sort({ name: 1 });
    res.json(users.map((user) => ({
      _id: user._id,
      name: user.name,
      email: user.email,
      profileImageUrl: resolveProfileImageUrl(user),
      initials: getInitialsFromName(user.name, user.firstName, user.lastName)
    })));
  } catch (error) {
    console.error('Error fetching shareable users:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// Get users a quote is shared with
app.get('/api/quotes/:name/shared-with', requireApiAuth, async (req, res) => {
  try {
    const { name } = req.params;
    const user = req.user;
    
    const quote = await SavedQuote.findOne({ name })
      .populate('createdBy', 'name')
      .populate('sharedWith.user', 'name email');
    
    if (!quote) {
      return res.status(404).json({ error: 'Quote not found' });
    }
    
    // Only owner or admin can see sharing details
    const isOwner = quote.createdBy && (quote.createdBy.name === user.name || quote.createdBy.name === user.fullName);
    if (user.role !== 'admin' && !isOwner) {
      return res.status(403).json({ error: 'Only the owner can manage sharing' });
    }
    
    res.json(quote.sharedWith || []);
  } catch (error) {
    console.error('Error fetching shared users:', error);
    res.status(500).json({ error: 'Failed to fetch shared users' });
  }
});

// Share a quote with a user
app.post('/api/quotes/:name/share', requireApiAuth, async (req, res) => {
  try {
    const { name } = req.params;
    const { userId, accessLevel } = req.body;
    const user = req.user;
    
    if (!userId) {
      return res.status(400).json({ error: 'User ID is required' });
    }
    
    if (accessLevel && !['read', 'full'].includes(accessLevel)) {
      return res.status(400).json({ error: 'Invalid access level' });
    }
    
    const quote = await SavedQuote.findOne({ name }).populate('createdBy', 'name');
    
    if (!quote) {
      return res.status(404).json({ error: 'Quote not found' });
    }
    
    // Only owner or admin can share
    const isOwner = quote.createdBy && (quote.createdBy.name === user.name || quote.createdBy.name === user.fullName);
    if (user.role !== 'admin' && !isOwner) {
      return res.status(403).json({ error: 'Only the owner can share this quote' });
    }
    
    // Check if user exists
    const targetUser = await LumQuoteUser.findById(userId);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    const existingShare = quote.sharedWith?.find((s) => shareUserId(s) === String(userId));
    if (existingShare) {
      existingShare.accessLevel = accessLevel || 'read';
      await quote.save();
      await shareLinkedProject(quote, userId, accessLevel || 'read');
      return res.json({ success: true, message: 'Access level updated' });
    }
    
    quote.sharedWith = quote.sharedWith || [];
    quote.sharedWith.push({
      user: userId,
      accessLevel: accessLevel || 'read',
      sharedAt: new Date()
    });
    
    await quote.save();
    const linkedProject = await shareLinkedProject(quote, userId, accessLevel || 'read');
    
    res.json({
      success: true,
      message: linkedProject
        ? `Quote and project shared with ${targetUser.name}`
        : `Quote shared with ${targetUser.name}`
    });
  } catch (error) {
    console.error('Error sharing quote:', error);
    res.status(500).json({ error: 'Failed to share quote' });
  }
});

// Remove share access from a user
app.delete('/api/quotes/:name/share/:userId', requireApiAuth, async (req, res) => {
  try {
    const { name, userId } = req.params;
    const user = req.user;
    
    const quote = await SavedQuote.findOne({ name }).populate('createdBy', 'name');
    
    if (!quote) {
      return res.status(404).json({ error: 'Quote not found' });
    }
    
    // Only owner or admin can remove sharing
    const isOwner = quote.createdBy && (quote.createdBy.name === user.name || quote.createdBy.name === user.fullName);
    if (user.role !== 'admin' && !isOwner) {
      return res.status(403).json({ error: 'Only the owner can manage sharing' });
    }
    
    // Remove from shared list
    quote.sharedWith = (quote.sharedWith || []).filter((s) => shareUserId(s) !== String(userId));
    await quote.save();
    
    res.json({ success: true, message: 'Share access removed' });
  } catch (error) {
    console.error('Error removing share:', error);
    res.status(500).json({ error: 'Failed to remove share access' });
  }
});
