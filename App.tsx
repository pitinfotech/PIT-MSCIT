
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { GoogleGenAI, Modality, LiveServerMessage } from '@google/genai';
import { decode, encode, decodeAudioData, createBlob } from './utils/audio';
import { SYSTEM_INSTRUCTION, MODEL_NAME, AUDIO_SAMPLE_RATE, INPUT_SAMPLE_RATE, AUDIO_BUFFER_SIZE } from './constants';
import { TranscriptionEntry, ConnectionStatus } from './types';

const App: React.FC = () => {
  const [status, setStatus] = useState<ConnectionStatus>(ConnectionStatus.IDLE);
  const [transcriptions, setTranscriptions] = useState<TranscriptionEntry[]>([]);
  const [currentInput, setCurrentInput] = useState('');
  const [currentOutput, setCurrentOutput] = useState('');
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [textInput, setTextInput] = useState('');
  const [isTypingResponse, setIsTypingResponse] = useState(false);

  const nextStartTimeRef = useRef(0);
  const audioContextRef = useRef<AudioContext | null>(null);
  const outputAudioContextRef = useRef<AudioContext | null>(null);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const sessionRef = useRef<any>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const transcriptListEndRef = useRef<HTMLDivElement>(null);

  const scrollToBottom = () => {
    transcriptListEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    scrollToBottom();
  }, [transcriptions, currentInput, currentOutput, isTypingResponse]);

  const stopSession = useCallback(() => {
    if (sessionRef.current) {
      sessionRef.current.close?.();
      sessionRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    sourcesRef.current.forEach(source => {
        try { source.stop(); } catch(e) {}
    });
    sourcesRef.current.clear();
    setStatus(ConnectionStatus.IDLE);
    setIsSpeaking(false);
  }, []);

  const clearHistory = () => {
    if (window.confirm('Are you sure you want to clear the conversation history?')) {
      setTranscriptions([]);
      setCurrentInput('');
      setCurrentOutput('');
    }
  };

  const startSession = async () => {
    try {
      setStatus(ConnectionStatus.CONNECTING);
      
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      
      if (!audioContextRef.current) {
        audioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: INPUT_SAMPLE_RATE });
      }
      if (!outputAudioContextRef.current) {
        outputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: AUDIO_SAMPLE_RATE });
      }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const sessionPromise = ai.live.connect({
        model: MODEL_NAME,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
          },
          systemInstruction: SYSTEM_INSTRUCTION,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          thinkingConfig: { thinkingBudget: 0 },
        },
        callbacks: {
          onopen: () => {
            setStatus(ConnectionStatus.CONNECTED);
            const source = audioContextRef.current!.createMediaStreamSource(stream);
            const scriptProcessor = audioContextRef.current!.createScriptProcessor(AUDIO_BUFFER_SIZE, 1, 1);
            
            scriptProcessor.onaudioprocess = (event) => {
              const inputData = event.inputBuffer.getChannelData(0);
              const pcmBlob = createBlob(inputData);
              if (sessionRef.current) {
                sessionRef.current.sendRealtimeInput({ media: pcmBlob });
              }
            };
            
            source.connect(scriptProcessor);
            scriptProcessor.connect(audioContextRef.current!.destination);
          },
          onmessage: async (message: LiveServerMessage) => {
            const base64Audio = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (base64Audio && outputAudioContextRef.current) {
              setIsSpeaking(true);
              const ctx = outputAudioContextRef.current;
              nextStartTimeRef.current = Math.max(nextStartTimeRef.current, ctx.currentTime);
              
              const audioBuffer = await decodeAudioData(decode(base64Audio), ctx, AUDIO_SAMPLE_RATE, 1);
              const source = ctx.createBufferSource();
              source.buffer = audioBuffer;
              source.connect(ctx.destination);
              source.addEventListener('ended', () => {
                sourcesRef.current.delete(source);
                if (sourcesRef.current.size === 0) setIsSpeaking(false);
              });
              source.start(nextStartTimeRef.current);
              nextStartTimeRef.current += audioBuffer.duration;
              sourcesRef.current.add(source);
            }

            if (message.serverContent?.interrupted) {
              sourcesRef.current.forEach(s => { try { s.stop(); } catch(e) {} });
              sourcesRef.current.clear();
              nextStartTimeRef.current = 0;
              setIsSpeaking(false);
            }

            if (message.serverContent?.inputTranscription) {
              setCurrentInput(prev => prev + (message.serverContent?.inputTranscription?.text || ''));
            }
            if (message.serverContent?.outputTranscription) {
              setCurrentOutput(prev => prev + (message.serverContent?.outputTranscription?.text || ''));
            }

            if (message.serverContent?.turnComplete) {
              setTranscriptions(prev => {
                const newEntries: TranscriptionEntry[] = [];
                if (currentInput) {
                  newEntries.push({ id: Math.random().toString(36), role: 'user', text: currentInput, timestamp: new Date() });
                }
                if (currentOutput) {
                  newEntries.push({ id: Math.random().toString(36), role: 'model', text: currentOutput, timestamp: new Date() });
                }
                return [...prev, ...newEntries];
              });
              setCurrentInput('');
              setCurrentOutput('');
            }
          },
          onerror: (e) => {
            console.error('Session error:', e);
            setStatus(ConnectionStatus.ERROR);
            stopSession();
          },
          onclose: () => {
            setStatus(ConnectionStatus.IDLE);
            setIsSpeaking(false);
          }
        }
      });

      sessionRef.current = await sessionPromise;
    } catch (err) {
      console.error('Failed to start session:', err);
      setStatus(ConnectionStatus.ERROR);
    }
  };

  const handleSendMessage = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!textInput.trim() || isTypingResponse) return;

    const userMessage = textInput.trim();
    setTextInput('');
    
    // Add user message to UI
    const userEntry: TranscriptionEntry = {
      id: Math.random().toString(36),
      role: 'user',
      text: userMessage,
      timestamp: new Date()
    };
    setTranscriptions(prev => [...prev, userEntry]);
    
    setIsTypingResponse(true);
    let fullResponse = '';

    try {
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      const responseStream = await ai.models.generateContentStream({
        model: 'gemini-3-flash-preview',
        contents: [
            { role: 'user', parts: [{ text: userMessage }] }
        ],
        config: {
          systemInstruction: SYSTEM_INSTRUCTION
        }
      });

      for await (const chunk of responseStream) {
        const text = chunk.text;
        if (text) {
          fullResponse += text;
          setCurrentOutput(fullResponse);
        }
      }

      setTranscriptions(prev => [...prev, {
        id: Math.random().toString(36),
        role: 'model',
        text: fullResponse,
        timestamp: new Date()
      }]);
      setCurrentOutput('');
    } catch (error) {
      console.error("Text chat error:", error);
    } finally {
      setIsTypingResponse(false);
    }
  };

  const suggestions = [
    "MSCIT म्हणजे काय?",
    "प्रवेशासाठी काय कागदपत्रे लागतात?",
    "कोर्सची फी किती आहे?",
    "शेतकऱ्यांसाठी काय फायदा आहे?",
    "तुमचा पत्ता कोठे आहे?"
  ];

  return (
    <div className="min-h-screen bg-[#f1f5f9] flex flex-col items-center py-4 sm:py-8 px-2 sm:px-4">
      <div className="w-full max-w-4xl bg-white rounded-3xl shadow-2xl overflow-hidden flex flex-col md:flex-row h-[90vh] md:h-[800px]">
        
        {/* Left Panel: Info & Suggestions */}
        <aside className="hidden md:flex w-80 bg-indigo-900 text-white p-8 flex-col justify-between">
          <div>
            <div className="relative group">
                <div className={`w-16 h-16 bg-white/20 backdrop-blur-md rounded-2xl flex items-center justify-center mb-6 border border-white/30 transition-all duration-500 ${isSpeaking ? 'scale-110 shadow-[0_0_20px_rgba(255,255,255,0.4)]' : ''}`}>
                    <span className="text-2xl font-black">PIT</span>
                </div>
                {isSpeaking && (
                    <>
                        <div className="absolute top-0 left-0 w-16 h-16 bg-white/10 rounded-2xl animate-ping pointer-events-none"></div>
                        <div className="absolute top-0 left-0 w-16 h-16 bg-white/5 rounded-2xl animate-[ping_2s_infinite] pointer-events-none delay-300"></div>
                    </>
                )}
            </div>
            
            <h2 className="text-2xl font-bold mb-2">Pritam Institute</h2>
            <p className="text-indigo-200 text-sm mb-8">Pombhurna's leading MSCIT Center</p>
            
            <div className="space-y-6">
              <div>
                <p className="text-xs font-bold uppercase tracking-widest text-indigo-400 mb-3">Quick Inquiries</p>
                <div className="space-y-2">
                  {suggestions.map((s, idx) => (
                    <button 
                      key={idx}
                      className="w-full text-left text-xs bg-white/5 hover:bg-white/10 p-3 rounded-xl transition-colors border border-white/5 flex items-center gap-2 group disabled:opacity-50"
                      onClick={() => { setTextInput(s); }}
                      disabled={isTypingResponse}
                    >
                      <span className="w-1.5 h-1.5 bg-indigo-400 rounded-full group-hover:scale-125 transition-transform"></span>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>

          <div className="space-y-4">
            <button 
              onClick={clearHistory}
              className="w-full flex items-center justify-center gap-2 bg-white/10 hover:bg-white/20 text-white/80 py-3 rounded-xl text-xs font-bold transition-all border border-white/10"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
              Clear Conversation
            </button>

            <div className="bg-indigo-800/50 p-4 rounded-2xl border border-indigo-700/50">
              <p className="text-[10px] text-indigo-300 uppercase font-bold mb-1">Founder & Director</p>
              <p className="font-semibold text-white">Pritam Mandre</p>
              <p className="text-xs text-indigo-300 mt-2">Professional MSCIT Training.</p>
            </div>
          </div>
        </aside>

        {/* Right Panel: Chat & Controls */}
        <main className="flex-1 flex flex-col bg-white">
          {/* Header */}
          <header className="p-4 md:p-6 border-b border-slate-100 flex items-center justify-between bg-white z-20">
            <div className="flex items-center gap-3">
              <div className="relative">
                <div className={`w-10 h-10 rounded-full flex items-center justify-center transition-all duration-300 ${isSpeaking ? 'bg-indigo-600 text-white ring-4 ring-indigo-100' : 'bg-indigo-100 text-indigo-600'}`}>
                  {isSpeaking ? (
                      <svg className="w-5 h-5 animate-pulse" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
                      </svg>
                  ) : (
                      <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                      </svg>
                  )}
                </div>
                {status === ConnectionStatus.CONNECTED && (
                  <span className="absolute bottom-0 right-0 w-3 h-3 bg-green-500 border-2 border-white rounded-full animate-pulse"></span>
                )}
              </div>
              <div>
                <h1 className="text-base font-bold text-slate-800">PIT MSCIT Counselor</h1>
                <p className="text-[10px] sm:text-xs text-slate-500 flex items-center gap-1 font-medium">
                  {status === ConnectionStatus.CONNECTED ? 'Voice Session Active' : 'Assistant Online'}
                </p>
              </div>
            </div>
            
            <div className="flex items-center gap-3">
               <button 
                 onClick={clearHistory}
                 className="md:hidden p-2 text-slate-400 hover:text-rose-500 transition-colors"
                 title="Clear Chat"
               >
                 <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                   <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                 </svg>
               </button>

               {status === ConnectionStatus.CONNECTED && (
                 <div className="flex gap-0.5 items-end h-5 px-3 bg-indigo-50 rounded-full py-1">
                    {[1,2,3,4,5,6,7].map(i => (
                      <div 
                        key={i} 
                        className={`w-0.5 bg-indigo-500 rounded-full transition-all duration-200 ${isSpeaking ? 'animate-[bounce_1s_infinite]' : 'h-1'}`}
                        style={{ height: isSpeaking ? `${20 + Math.random() * 80}%` : '4px', animationDelay: `${i * 0.1}s` }}
                      ></div>
                    ))}
                 </div>
               )}
            </div>
          </header>

          {/* Messages Area */}
          <section className="flex-1 overflow-y-auto p-4 md:p-8 space-y-6 bg-slate-50/30 scroll-smooth">
            {transcriptions.length === 0 && !currentInput && !currentOutput && !isTypingResponse && (
              <div className="h-full flex flex-col items-center justify-center text-center px-4 py-12">
                <div className="w-24 h-24 bg-white rounded-3xl flex items-center justify-center mb-6 transform rotate-3 shadow-xl border border-slate-100">
                  <svg className="w-12 h-12 text-indigo-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" d="M17 8h2a2 2 0 012 2v6a2 2 0 01-2 2h-2v4l-4-4H9a1.994 1.994 0 01-1.414-.586m0 0L11 14h4a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2v4l.586-.586z" />
                  </svg>
                </div>
                <h3 className="text-xl font-bold text-slate-800">Namaskar!</h3>
                <p className="text-slate-500 mt-2 max-w-xs text-sm leading-relaxed">
                  Pritam Institute मध्ये तुमचे स्वागत आहे. तुम्ही आमच्याशी बोलू शकता किंवा खाली मेसेज टाईप करू शकता.
                </p>
              </div>
            )}

            {transcriptions.map((t) => (
              <div key={t.id} className={`flex items-end gap-2 ${t.role === 'user' ? 'flex-row-reverse' : 'flex-row'} animate-in fade-in duration-500`}>
                <div className={`w-8 h-8 rounded-full flex-shrink-0 flex items-center justify-center text-[10px] font-bold shadow-sm ${
                  t.role === 'user' ? 'bg-indigo-600 text-white' : 'bg-white text-indigo-600 border border-indigo-100'
                }`}>
                  {t.role === 'user' ? 'ME' : 'PIT'}
                </div>
                <div className={`max-w-[80%] px-4 py-3 rounded-2xl shadow-sm text-sm ${
                  t.role === 'user' 
                    ? 'bg-indigo-600 text-white rounded-br-none' 
                    : 'bg-white text-slate-800 rounded-bl-none border border-slate-100'
                }`}>
                  <p className="leading-relaxed whitespace-pre-wrap">{t.text}</p>
                </div>
              </div>
            ))}

            {currentInput && (
              <div className="flex items-end gap-2 flex-row-reverse">
                <div className="w-8 h-8 rounded-full bg-indigo-400 text-white flex items-center justify-center text-[10px] font-bold">...</div>
                <div className="max-w-[75%] px-4 py-3 rounded-2xl bg-indigo-50 text-indigo-700 rounded-br-none border border-indigo-100 italic">
                  <p className="text-xs">{currentInput}</p>
                </div>
              </div>
            )}

            {(currentOutput || isTypingResponse) && (
              <div className="flex items-end gap-2 animate-pulse">
                <div className="w-8 h-8 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center text-[10px] font-bold">PIT</div>
                <div className="max-w-[75%] px-4 py-3 rounded-2xl bg-white text-slate-500 rounded-bl-none border border-slate-100">
                  {currentOutput ? (
                      <p className="text-sm">{currentOutput}</p>
                  ) : (
                      <div className="flex gap-1 py-1 px-2">
                        <div className="w-1.5 h-1.5 bg-slate-300 rounded-full animate-bounce"></div>
                        <div className="w-1.5 h-1.5 bg-slate-300 rounded-full animate-bounce delay-100"></div>
                        <div className="w-1.5 h-1.5 bg-slate-300 rounded-full animate-bounce delay-200"></div>
                      </div>
                  )}
                </div>
              </div>
            )}

            <div ref={transcriptListEndRef} className="h-4" />
          </section>

          {/* Chat Input & Controls */}
          <footer className="p-4 md:p-6 bg-white border-t border-slate-100">
            <div className="max-w-3xl mx-auto space-y-4">
              
              {/* Text Input Row */}
              <form onSubmit={handleSendMessage} className="flex items-center gap-2">
                <div className="flex-1 relative">
                    <input 
                      type="text" 
                      value={textInput}
                      onChange={(e) => setTextInput(e.target.value)}
                      placeholder="Type your question here..."
                      className="w-full bg-slate-100 hover:bg-slate-200/70 focus:bg-white border-2 border-transparent focus:border-indigo-500 rounded-full py-3 px-6 text-sm transition-all outline-none pr-12 shadow-inner"
                      disabled={isTypingResponse}
                    />
                    <button 
                      type="submit"
                      disabled={!textInput.trim() || isTypingResponse}
                      className="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center rounded-full bg-indigo-600 text-white shadow-md hover:bg-indigo-700 disabled:bg-slate-300 transition-colors"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M5 10l7-7m0 0l7 7m-7-7v18" />
                      </svg>
                    </button>
                </div>
                
                {/* Micro Toggle Button */}
                <button
                  type="button"
                  onClick={status === ConnectionStatus.CONNECTED ? stopSession : startSession}
                  disabled={status === ConnectionStatus.CONNECTING}
                  className={`w-12 h-12 flex items-center justify-center rounded-full shadow-lg transition-all active:scale-90 ${
                    status === ConnectionStatus.CONNECTED 
                      ? 'bg-rose-500 hover:bg-rose-600 text-white animate-pulse' 
                      : 'bg-indigo-100 text-indigo-600 hover:bg-indigo-200'
                  }`}
                  title={status === ConnectionStatus.CONNECTED ? "Stop Voice Mode" : "Start Voice Mode"}
                >
                  {status === ConnectionStatus.CONNECTING ? (
                    <div className="w-4 h-4 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin"></div>
                  ) : status === ConnectionStatus.CONNECTED ? (
                    <svg className="w-6 h-6" fill="currentColor" viewBox="0 0 20 20">
                      <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8 7a1 1 0 00-1 1v4a1 1 0 001 1h4a1 1 0 001-1V8a1 1 0 00-1-1H8z" clipRule="evenodd" />
                    </svg>
                  ) : (
                    <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
                    </svg>
                  )}
                </button>
              </form>

              {/* Suggestions Row for Mobile */}
              <div className="flex md:hidden overflow-x-auto gap-2 py-1 scrollbar-hide no-scrollbar">
                {suggestions.map((s, i) => (
                  <button 
                    key={i} 
                    onClick={() => setTextInput(s)}
                    className="whitespace-nowrap text-[11px] font-bold bg-white border border-slate-200 px-3 py-1.5 rounded-full text-slate-600 active:bg-slate-100"
                  >
                    {s}
                  </button>
                ))}
              </div>

              <div className="flex items-center justify-center gap-4 text-slate-400 text-[10px] font-bold uppercase tracking-widest pt-2">
                <div className="flex items-center gap-1.5">
                  <div className={`w-1.5 h-1.5 rounded-full ${status === ConnectionStatus.CONNECTED ? 'bg-green-500' : 'bg-slate-300'}`}></div>
                  {status === ConnectionStatus.CONNECTED ? 'Live Voice' : 'Text Chat Ready'}
                </div>
                <div className="h-2 w-[1px] bg-slate-200"></div>
                <div className="flex items-center gap-1">
                   PIT Pombhurna
                </div>
              </div>
            </div>
          </footer>
        </main>
      </div>

      {/* External Branding */}
      <footer className="mt-8 text-center text-slate-400 text-[11px] font-medium max-w-lg space-y-1">
        <p>Pritam Mandre Education Group • PIT Pombhurna</p>
        <p>Maharashtra State Certificate in Information Technology (MSCIT)</p>
      </footer>
    </div>
  );
};

export default App;
