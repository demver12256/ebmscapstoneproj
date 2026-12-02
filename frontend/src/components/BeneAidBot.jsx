import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { Bot, X, Send, Sparkles, RotateCcw } from 'lucide-react';
import { beneficiaryApi, botApi } from '../services/api';
import { useAuth } from '../context/AuthContext';

const LANDING_EXPERIENCE = {
  greeting: 'Magandang araw! Ako si BeneAid Assistant. Ang BeneAid ay system para matulungan ang beneficiaries at staff sa pag-asikaso ng records, applications, assistance, announcements, at iba pang serbisyo. Ano ang gusto mong malaman tungkol sa system?',
  suggestions: [
    'Ano ang BeneAid?',
    'Ano ang mga pangunahing feature ng system?',
    'Paano nakakatulong ang BeneAid sa beneficiaries?',
    'Paano magparehistro bilang beneficiary?'
  ]
};

const ROLE_EXPERIENCES = {
  admin: {
    label: 'DSWD Administrator',
    suggestions: ['Ano ang mga pangunahing DSWD admin features?', 'Paano mag-manage ng beneficiary records?', 'Paano gumawa ng announcement at pumili ng audience?', 'Paano mag-monitor ng distribution at reports?']
  },
  mswdo_admin: {
    label: 'MSWDO Administrator',
    suggestions: ['Ano ang mga pangunahing MSWDO admin features?', 'Paano i-review ang assistance requests?', 'Paano gumawa ng announcement para sa coordination?', 'Saan makikita ang reports at staff accounts?']
  },
  senior_citizen_admin: {
    label: 'OSCA / Senior Citizen Administrator',
    suggestions: ['Ano ang mga OSCA admin features?', 'Paano mag-manage ng senior citizen records?', 'Paano mag-coordinate ng senior citizen announcements?', 'Paano mag-monitor ng senior distributions at attendance?']
  },
  pwd_admin: {
    label: 'PDAO / PWD Administrator',
    suggestions: ['Ano ang mga PDAO admin features?', 'Paano mag-manage ng PWD beneficiary records?', 'Paano mag-coordinate ng PWD announcements?', 'Paano mag-monitor ng PWD distributions at attendance?']
  },
  staff: {
    label: 'DSWD Staff',
    suggestions: ['Ano ang mga DSWD staff features?', 'Paano mag-update at maghanap ng beneficiary records?', 'Paano gumawa ng announcement at mag-track ng attendance?', 'Paano mag-record ng distribution claims?']
  },
  barangay: {
    label: 'Barangay Staff',
    suggestions: ['Ano ang mga Barangay staff features?', 'Paano maghanap ng beneficiaries sa barangay?', 'Paano gumamit ng attendance o distribution scanner?', 'Paano gumawa ng announcement para sa barangay?']
  },
  mswdo_staff: {
    label: 'MSWDO Staff',
    suggestions: ['Ano ang mga MSWDO staff features?', 'Paano i-review ang assistance requests?', 'Paano gumawa ng announcement para sa coordination?', 'Paano gumamit ng attendance o distribution scanner?']
  },
  senior_citizen_staff: {
    label: 'OSCA / Senior Citizen Staff',
    suggestions: ['Ano ang mga OSCA staff features?', 'Paano maghanap ng senior citizen records?', 'Paano gumamit ng attendance o distribution scanner?', 'Paano gumawa ng senior citizen announcement?']
  },
  pwd_staff: {
    label: 'PDAO / PWD Staff',
    suggestions: ['Ano ang mga PDAO staff features?', 'Paano maghanap ng PWD records?', 'Paano gumamit ng attendance o distribution scanner?', 'Paano gumawa ng PWD announcement?']
  }
};

const PAGE_EXPERIENCES = {
  dashboard: { label: 'Dashboard', roles: ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'staff', 'barangay', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff', 'beneficiary'], suggestions: ['Ano ang makikita sa Dashboard?', 'Paano basahin ang status o summary sa page na ito?'] },
  beneficiaries: { label: 'Beneficiaries', roles: ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'staff', 'barangay', 'senior_citizen_staff', 'pwd_staff'], suggestions: ['Paano maghanap at mag-filter ng beneficiary records?', 'Anong detalye ang makikita sa beneficiary record?'] },
  'senior-citizen-admin': { label: 'Senior Citizen Admin', roles: ['senior_citizen_admin'], suggestions: ['Ano ang summary at tools sa Senior Citizen Admin page?', 'Paano mag-manage ng senior citizen beneficiary records?'] },
  'pwd-admin': { label: 'PWD Admin', roles: ['pwd_admin'], suggestions: ['Ano ang summary at tools sa PWD Admin page?', 'Paano mag-manage ng PWD beneficiary records?'] },
  barangays: { label: 'Barangays', roles: ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'staff', 'barangay', 'senior_citizen_staff', 'pwd_staff'], suggestions: ['Anong impormasyon ang makikita sa Barangays page?', 'Paano gamitin ang barangay records sa pag-filter?'] },
  programs: { label: 'Programs', roles: ['admin', 'staff', 'barangay'], suggestions: ['Paano mag-manage ng benefit programs?', 'Paano makita kung aling beneficiaries ang naka-enroll?'] },
  distributions: { label: 'Distributions', roles: ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'staff', 'barangay', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'], suggestions: ['Paano gumawa o mag-manage ng distribution event?', 'Paano makita ang claim progress?', 'Paano i-record ang claim gamit ang RFID o QR?'] },
  'rfid-scanner': { label: 'Distribution Scanner', roles: ['staff', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff', 'barangay'], suggestions: ['Paano mag-scan ng RFID o QR sa distribution?', 'Paano tingnan kung na-record ang claim?'] },
  'rfid-attendance': { label: 'Attendance Scanner', roles: ['staff', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff', 'barangay'], suggestions: ['Paano mag-record ng attendance gamit ang scanner?', 'Ano ang gagawin kapag hindi mabasa ang QR o RFID?'] },
  'announcement-scanner': { label: 'Announcement Attendance Scanner', roles: ['staff', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff', 'barangay'], suggestions: ['Paano mag-scan ng QR para sa announcement attendance?', 'Paano tingnan kung naitala ang attendance?'] },
  announcements: { label: 'Announcements', roles: ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'staff', 'barangay', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'], suggestions: ['Paano gumawa at mag-publish ng announcement?', 'Paano pumili ng target audience?', 'Paano mag-notify sa OSCA o PDAO?', 'Paano mag-assign ng staff at mag-track ng attendance?'] },
  'assistance-requests': { label: 'Assistance Requests', roles: ['admin', 'mswdo_admin', 'mswdo_staff', 'staff', 'barangay'], suggestions: ['Paano i-review ang assistance request?', 'Ano ang ibig sabihin ng request statuses?', 'Paano mag-update ng request pagkatapos ng review?'] },
  'interventions-management': { label: 'Interventions', roles: ['admin', 'staff', 'barangay'], suggestions: ['Paano mag-review ng intervention records?', 'Paano i-verify ang assistance na natanggap mula sa ibang agency?'] },
  'my-attendance': { label: 'My Attendance', roles: ['beneficiary'], suggestions: ['Saan makikita ang attendance history?', 'Ano ang ibig sabihin ng Present, Pending, o Absent?'] },
  attendance: { label: 'Attendance', roles: ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'staff', 'barangay', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff', 'beneficiary'], suggestions: ['Paano tingnan o i-record ang attendance?', 'Paano itama ang maling attendance record?'] },
  'my-benefits': { label: 'My Assistance', roles: ['beneficiary'], suggestions: ['Saan makikita ang assistance at distribution records?', 'Paano tingnan kung naitala ang natanggap na ayuda?'] },
  'request-assistance': { label: 'Request Assistance', roles: ['beneficiary'], suggestions: ['Paano magsumite ng assistance request?', 'Saan makikita ang status ng request?', 'Anong assistance types ang nasa form?'] },
  'my-interventions': { label: 'My Interventions', roles: ['beneficiary'], suggestions: ['Paano magsumite ng intervention record?', 'Paano makita kung na-review na ang intervention?'] },
  'my-profile': { label: 'My Profile', roles: ['beneficiary'], suggestions: ['Saan makikita ang Digital QR Pass?', 'Paano i-update ang profile details?', 'Paano i-download o i-print ang QR Pass?'] },
  notifications: { label: 'Notifications', roles: ['beneficiary'], suggestions: ['Saan makikita ang mga announcement notice?', 'Paano basahin ang notification details?'] },
  users: { label: 'Users', roles: ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin'], suggestions: ['Paano maghanap ng user account?', 'Ano ang ibig sabihin ng Active at Inactive account?'] },
  reports: { label: 'Reports', roles: ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'staff', 'barangay', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'], suggestions: ['Anong reports ang available?', 'Paano gamitin ang filters sa Reports page?'] },
  messages: { label: 'Messages', roles: ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'staff', 'barangay', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff', 'beneficiary'], suggestions: ['Paano mag-message sa staff o beneficiary?', 'Saan makikita ang conversation history?'] },
  logs: { label: 'Logs', roles: ['admin'], suggestions: ['Ano ang laman ng System Log, SMS Log, at Audit Logs?', 'Paano mag-filter o maghanap ng log entry?'] }
};

function getBotExperience(user, pathname, beneficiaryStatus) {
  if (pathname === '/' || !user?.role) {
    return { key: 'landing', ...LANDING_EXPERIENCE };
  }

  const pathParts = pathname.split('/').filter(Boolean);
  const pageKey = pathParts[0] === 'dashboard' ? (pathParts[1] || 'dashboard') : '';
  const page = PAGE_EXPERIENCES[pageKey];

  if (user.role === 'beneficiary') {
    const isApproved = beneficiaryStatus === 'Approved';
    const isRejected = beneficiaryStatus === 'Rejected';
    const baseSuggestions = isApproved
      ? ['Saan makikita ang Digital QR Pass?', 'Paano tingnan ang My Assistance at distribution records?', 'Paano mag-request ng assistance?', 'Saan makikita ang meeting attendance?']
      : isRejected
        ? ['Saan makikita ang rejection reason?', 'Paano ayusin at muling isumite ang application?', 'Ano ang features ng beneficiary portal kapag approved na?', 'Paano mag-message sa staff?']
        : ['Saan makikita ang application progress?', 'Ano ang ibig sabihin ng Pending o Under Review?', 'Ano ang dapat gawin kapag rejected ang application?', 'Ano ang magagawa ko kapag na-approve na?'];
    const canUsePage = page?.roles.includes('beneficiary');
    const pageQuestions = canUsePage ? page.suggestions : [];
    const suggestions = [...pageQuestions, ...baseSuggestions]
      .filter((question, index, all) => all.indexOf(question) === index)
      .slice(0, 4);
    return {
      key: `beneficiary:${isApproved ? 'approved' : isRejected ? 'rejected' : 'pending'}:${pageKey}`,
      greeting: isApproved
        ? 'Kumusta! Maaari kitang gabayan sa beneficiary portal—QR Pass, assistance records, requests, attendance, profile, at notifications. Ano ang gusto mong hanapin?'
        : 'Kumusta! Maaari kitang tulungan intindihin ang beneficiary application, application status, at mga susunod na hakbang. Ano ang gusto mong malaman?',
      suggestions
    };
  }

  const roleExperience = ROLE_EXPERIENCES[user.role] || {
    label: 'BeneAid Staff',
    suggestions: ['Ano ang mga feature ng aking dashboard?', 'Paano mag-manage ng records?', 'Paano gumawa ng announcement?', 'Paano gumamit ng reports?']
  };
  const canUsePage = page?.roles.includes(user.role);
  const pageQuestions = canUsePage ? page.suggestions : [];
  const suggestions = [...pageQuestions, ...roleExperience.suggestions].filter((question, index, all) => all.indexOf(question) === index).slice(0, 4);

  return {
    key: `${user.role}:${pageKey || 'portal'}`,
    greeting: `Kumusta! Ikaw ay naka-login bilang ${roleExperience.label}. Maaari kitang gabayan sa mga function at feature ng iyong mga page${canUsePage ? `, kasama ang ${page.label}` : ''}. Ano ang gusto mong malaman?`,
    suggestions
  };
}

export default function BeneAidBot() {
  const { user } = useAuth();
  const location = useLocation();
  const [beneficiaryStatus, setBeneficiaryStatus] = useState(user?.beneficiary?.status || null);
  const experience = useMemo(
    () => getBotExperience(user, location.pathname, beneficiaryStatus),
    [user, location.pathname, beneficiaryStatus]
  );
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState([
    {
      id: 1,
      sender: 'bot',
      text: experience.greeting,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    }
  ]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [suggestedQuestions, setSuggestedQuestions] = useState(experience.suggestions);
  const messagesEndRef = useRef(null);

  useEffect(() => {
    if (user?.role !== 'beneficiary') {
      setBeneficiaryStatus(null);
      return;
    }
    let isCurrent = true;
    setBeneficiaryStatus(user?.beneficiary?.status || null);
    beneficiaryApi.getMe()
      .then((res) => {
        if (isCurrent) setBeneficiaryStatus(res.data?.data?.status || null);
      })
      .catch(() => {
        if (isCurrent) setBeneficiaryStatus(null);
      });
    return () => { isCurrent = false; };
  }, [user?.id, user?.role, user?.beneficiary?.status, location.pathname]);

  useEffect(() => {
    setSuggestedQuestions(experience.suggestions);
    setMessages((previous) => {
      if (previous.length === 1 && previous[0]?.sender === 'bot') {
        return [{ ...previous[0], text: experience.greeting }];
      }
      return previous;
    });
  }, [experience]);

  // Draggable position state
  const [position, setPosition] = useState(() => {
    if (typeof window !== 'undefined') {
      return {
        x: Math.max(16, window.innerWidth - 76),
        y: Math.max(16, window.innerHeight - 76)
      };
    }
    return { x: 500, y: 500 };
  });

  const dragRef = useRef({
    isDragging: false,
    hasMoved: false,
    startX: 0,
    startY: 0,
    posX: 0,
    posY: 0,
  });

  // Clamp position on window resize
  useEffect(() => {
    const handleResize = () => {
      setPosition((prev) => ({
        x: Math.min(Math.max(16, prev.x), window.innerWidth - 76),
        y: Math.min(Math.max(16, prev.y), window.innerHeight - 76)
      }));
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    if (isOpen) {
      scrollToBottom();
    }
  }, [messages, isOpen]);

  // Pointer dragging handlers
  const handlePointerDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch (err) {}
    dragRef.current = {
      isDragging: true,
      hasMoved: false,
      startX: e.clientX,
      startY: e.clientY,
      posX: position.x,
      posY: position.y,
    };
  };

  const handlePointerMove = (e) => {
    if (!dragRef.current.isDragging) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (Math.hypot(dx, dy) > 4) {
      dragRef.current.hasMoved = true;
      const newX = Math.max(12, Math.min(window.innerWidth - 68, dragRef.current.posX + dx));
      const newY = Math.max(12, Math.min(window.innerHeight - 68, dragRef.current.posY + dy));
      setPosition({ x: newX, y: newY });
    }
  };

  const handlePointerUp = (e) => {
    if (dragRef.current.isDragging) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch (err) {}
      if (!dragRef.current.hasMoved) {
        setIsOpen((prev) => !prev);
      }
      dragRef.current.isDragging = false;
    }
  };

  const handlePointerCancel = () => {
    dragRef.current.isDragging = false;
  };

  const handleSend = async (textToSend) => {
    const query = (textToSend || input).trim();
    if (!query || loading) return;

    const userMsg = {
      id: Date.now(),
      sender: 'user',
      text: query,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };

    setMessages((prev) => [...prev, userMsg]);
    if (!textToSend) setInput('');
    setLoading(true);

    try {
      const res = await botApi.chat({ message: query, page: location.pathname });
      if (res.data && res.data.success) {
        const botMsg = {
          id: Date.now() + 1,
          sender: 'bot',
          text: res.data.reply,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        };
        setMessages((prev) => [...prev, botMsg]);
      } else {
        throw new Error(res.data?.message || 'Error occurred');
      }
    } catch (err) {
      const errorMsg = {
        id: Date.now() + 1,
        sender: 'bot',
        text: err.response?.data?.reply || 'Paumanhin, hindi maabot ang bot server sa ngayon. Pakisubukang muli o mag-login para makipag-ugnayan sa staff.',
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
      setMessages((prev) => [...prev, errorMsg]);
    } finally {
      setLoading(false);
    }
  };

  const handleReset = () => {
    setMessages([
      {
        id: Date.now(),
        sender: 'bot',
        text: experience.greeting,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      }
    ]);
    setSuggestedQuestions(experience.suggestions);
  };

  const renderFormattedText = (text) => {
    return text.split('\n').map((line, idx) => {
      const parts = line.split(/(\*\*.*?\*\*)/g);
      const renderedParts = parts.map((part, pIdx) => {
        if (part.startsWith('**') && part.endsWith('**')) {
          return <strong key={pIdx} className="font-semibold text-slate-900">{part.slice(2, -2)}</strong>;
        }
        return part;
      });

      return (
        <React.Fragment key={idx}>
          {renderedParts}
          {idx < text.split('\n').length - 1 && <br />}
        </React.Fragment>
      );
    });
  };

  // Compute smart coordinates for the chat window clamped to screen
  const chatWidth = typeof window !== 'undefined' ? Math.min(390, window.innerWidth - 24) : 390;
  const chatHeight = typeof window !== 'undefined' ? Math.min(560, window.innerHeight - 30) : 560;

  let chatLeft = position.x - chatWidth + 56;
  if (chatLeft < 12) chatLeft = 12;
  if (typeof window !== 'undefined' && chatLeft + chatWidth > window.innerWidth - 12) {
    chatLeft = Math.max(12, window.innerWidth - chatWidth - 12);
  }

  let chatTop = position.y - chatHeight - 12;
  if (chatTop < 12) {
    if (typeof window !== 'undefined' && position.y + 68 + chatHeight <= window.innerHeight - 12) {
      chatTop = position.y + 68;
    } else {
      chatTop = Math.max(12, (typeof window !== 'undefined' ? window.innerHeight : 600) - chatHeight - 12);
    }
  }

  return (
    <>
      {/* Floating Draggable Bot Icon Button */}
      <div
        style={{
          position: 'fixed',
          left: `${position.x}px`,
          top: `${position.y}px`,
          zIndex: 9999,
          touchAction: 'none',
        }}
        className="font-sans antialiased"
      >
        <button
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          style={{ touchAction: 'none' }}
          className="group relative flex items-center justify-center w-14 h-14 rounded-full bg-gradient-to-tr from-[#002870] via-[#00338D] to-[#0052cc] text-white shadow-2xl hover:shadow-[#00338D]/50 cursor-grab active:cursor-grabbing hover:scale-105 active:scale-95 transition-transform duration-150 select-none border-2 border-white/20"
          aria-label="Open BeneAid Chatbot"
          title="BeneAid Assistant (Maaaring i-drag kahit saan)"
        >
          <div className="relative flex items-center justify-center">
            <Bot className="w-7 h-7 text-white pointer-events-none" />
            <span className="absolute -top-1 -right-1 flex h-3 w-3 pointer-events-none">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-3 w-3 bg-emerald-500 border border-white"></span>
            </span>
          </div>
        </button>
      </div>

      {/* Chat Window Modal */}
      {isOpen && (
        <div
          style={{
            position: 'fixed',
            left: `${chatLeft}px`,
            top: `${chatTop}px`,
            zIndex: 9999,
            width: `${chatWidth}px`,
            height: `${chatHeight}px`,
          }}
          className="flex flex-col bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden animate-in fade-in zoom-in-95 duration-200 font-sans antialiased"
        >
          {/* Header */}
          <div className="bg-gradient-to-r from-[#00338D] via-[#0047AB] to-[#002870] text-white p-3.5 flex items-center justify-between shadow-md select-none">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-white p-0.5 flex items-center justify-center border border-white/20 shadow-sm shrink-0">
                <img src="/beniaid-logo.png" alt="BeneAid Bot" className="w-full h-full rounded-full object-contain" />
              </div>
              <div>
                <div className="flex items-center gap-1.5">
                  <h3 className="font-bold text-sm tracking-wide">BeneAid Assistant</h3>
                  <span className="text-[10px] bg-emerald-500/30 text-emerald-200 font-semibold px-1.5 py-0.2 rounded border border-emerald-400/30">AI Bot</span>
                </div>
                <p className="text-[11px] text-white/80 flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 inline-block animate-ping"></span>
                  AI Helpdesk • Huwag magpadala ng sensitibong detalye
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={handleReset}
                title="Restart Chat"
                className="p-1.5 text-white/70 hover:text-white hover:bg-white/10 rounded-lg transition"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
              <button
                onClick={() => setIsOpen(false)}
                title="Close"
                className="p-1.5 text-white/70 hover:text-white hover:bg-white/10 rounded-lg transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          <div className="px-3 py-1.5 text-[9px] leading-snug text-slate-600 bg-blue-50 border-b border-blue-100">Kapag naka-configure ang Groq, ipoproseso nito ang iyong tanong. Huwag magsama ng sensitibong personal, medikal, o pinansyal na detalye.</div>

          {/* Messages Area */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3.5 bg-slate-50/60">
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex gap-2.5 ${msg.sender === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                {msg.sender === 'bot' && (
                  <div className="w-7 h-7 rounded-lg bg-[#00338D] text-white flex items-center justify-center shrink-0 shadow-xs mt-0.5">
                    <Bot className="w-4 h-4 text-emerald-300" />
                  </div>
                )}
                <div
                  className={`max-w-[80%] rounded-2xl px-3.5 py-2.5 text-xs shadow-xs leading-relaxed ${
                    msg.sender === 'user'
                      ? 'bg-[#00338D] text-white rounded-br-xs'
                      : 'bg-white text-slate-700 border border-slate-200/90 rounded-bl-xs'
                  }`}
                >
                  <div className="break-words">{renderFormattedText(msg.text)}</div>
                  <div
                    className={`text-[9px] mt-1 text-right ${
                      msg.sender === 'user' ? 'text-white/60' : 'text-slate-400'
                    }`}
                  >
                    {msg.timestamp}
                  </div>
                </div>
              </div>
            ))}

            {loading && (
              <div className="flex gap-2.5 justify-start items-center">
                <div className="w-7 h-7 rounded-lg bg-[#00338D] text-white flex items-center justify-center shrink-0">
                  <Bot className="w-4 h-4 text-emerald-300" />
                </div>
                <div className="bg-white border border-slate-200 rounded-2xl rounded-bl-xs px-3.5 py-2 text-xs text-slate-500 flex items-center gap-2 shadow-sm">
                  <span className="flex gap-1">
                    <span className="w-1.5 h-1.5 bg-[#00338D] rounded-full animate-bounce [animation-delay:-0.3s]"></span>
                    <span className="w-1.5 h-1.5 bg-[#00338D] rounded-full animate-bounce [animation-delay:-0.15s]"></span>
                    <span className="w-1.5 h-1.5 bg-[#00338D] rounded-full animate-bounce"></span>
                  </span>
                  <span className="text-[11px] font-medium">Nagsusulat...</span>
                </div>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* Suggested Quick Questions */}
          {suggestedQuestions.length > 0 && (
            <div className="px-3 py-2 bg-slate-100/90 border-t border-slate-200/80 overflow-x-auto no-scrollbar">
              <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1.5 flex items-center gap-1">
                <Sparkles className="w-3 h-3 text-amber-500" />
                Mabilisang Tanong:
              </div>
              <div className="flex gap-1.5 flex-wrap">
                {suggestedQuestions.map((q, idx) => (
                  <button
                    key={idx}
                    onClick={() => handleSend(q)}
                    disabled={loading}
                    className="text-[11px] bg-white hover:bg-blue-50 text-[#00338D] hover:text-[#002870] border border-blue-200 rounded-full px-2.5 py-1 text-left whitespace-nowrap transition-all shadow-xs active:scale-95 disabled:opacity-50"
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Input Box */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleSend();
            }}
            className="p-2.5 bg-white border-t border-slate-200 flex items-center gap-2"
          >
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Magtanong dito (hal. QR code, ayuda)..."
              disabled={loading}
              className="flex-1 bg-slate-100 text-slate-800 text-xs px-3.5 py-2.5 rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-[#00338D]/30 focus:border-[#00338D] disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={!input.trim() || loading}
              className="bg-[#00338D] hover:bg-[#002870] disabled:bg-slate-300 text-white p-2.5 rounded-xl shadow-sm transition active:scale-95"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </div>
      )}
    </>
  );
}
