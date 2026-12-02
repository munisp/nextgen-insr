/**
 * AdvisorWidget.tsx — W16 PUBLIC LLM ADVISOR (2026-12-02 W16)
 *
 * Chat UI + estimate card + lead form with explicit consent checkbox.
 * 2G-friendly: no heavy deps, minimal bundle, lazy-loadable.
 * Pattern: self-contained widget that can be dropped into any public page.
 */
import { useState, useRef, useEffect } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { toast } from "sonner";

type ChatMessage = {
  role: "user" | "advisor";
  text: string;
  estimates?: Array<{
    productCode: string;
    productName: string;
    premiumKobo: number;
    disclaimer: string;
  }>;
};

function generateSessionId(): string {
  return crypto.randomUUID();
}

function formatKobo(kobo: number): string {
  if (kobo <= 0) return "—";
  return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export default function AdvisorWidget() {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputText, setInputText] = useState("");
  const [sessionId] = useState(() => generateSessionId());
  const [locale] = useState<"en" | "ha" | "yo" | "ig">("en");
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Estimate state
  const [estimateProductCode, setEstimateProductCode] = useState("");
  const [estimateSumInsured, setEstimateSumInsured] = useState("");
  const [estimateAge, setEstimateAge] = useState("");
  const [estimateResult, setEstimateResult] = useState<{
    productName: string;
    premiumKobo: number;
    totalPayableNGN: number;
    disclaimer: string;
  } | null>(null);

  // Lead form state
  const [showLeadForm, setShowLeadForm] = useState(false);
  const [leadName, setLeadName] = useState("");
  const [leadPhone, setLeadPhone] = useState("");
  const [leadProduct, setLeadProduct] = useState("");
  const [leadConsent, setLeadConsent] = useState(false);

  const adviseMutation = trpc.publicAdvisor.advise.useMutation({
    onError: err => toast.error(err.message),
  });

  const estimateQuery = trpc.publicAdvisor.estimate.useQuery(
    {
      productCode: estimateProductCode,
      riskInputs: {
        sumInsured: Number(estimateSumInsured) || 0,
        age: estimateAge ? Number(estimateAge) : undefined,
      },
    },
    { enabled: false }
  );

  const captureLeadMutation = trpc.publicAdvisor.captureLead.useMutation({
    onSuccess: () => {
      toast.success("Interest registered. We will contact you shortly.");
      setShowLeadForm(false);
      setLeadName("");
      setLeadPhone("");
      setLeadProduct("");
      setLeadConsent(false);
    },
    onError: err => toast.error(err.message),
  });

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const sendMessage = async () => {
    const text = inputText.trim();
    if (!text) return;
    setInputText("");
    setMessages(prev => [...prev, { role: "user", text }]);

    try {
      const res = await adviseMutation.mutateAsync({
        message: text,
        sessionId,
        locale,
      });
      setMessages(prev => [
        ...prev,
        {
          role: "advisor",
          text: res.narrative,
          estimates: res.estimates,
        },
      ]);
    } catch {
      // error already toasted by mutation onError
    }
  };

  const runEstimate = async () => {
    if (!estimateProductCode || !estimateSumInsured) {
      toast.error("Enter product code and sum insured");
      return;
    }
    try {
      const res = await estimateQuery.refetch();
      if (res.data) {
        setEstimateResult({
          productName: res.data.productName,
          premiumKobo: res.data.premiumKobo,
          totalPayableNGN: res.data.totalPayableNGN,
          disclaimer: res.data.disclaimer,
        });
      }
    } catch {
      // error handled by query
    }
  };

  const submitLead = () => {
    if (!leadName || !leadPhone || !leadProduct) {
      toast.error("Fill all required fields");
      return;
    }
    if (!leadConsent) {
      toast.error("You must consent to be contacted");
      return;
    }
    captureLeadMutation.mutate({
      name: leadName,
      phone: leadPhone,
      productInterest: leadProduct,
      source: "advisor",
      locale,
      consent: true,
      website: "", // honeypot — must be empty
    });
  };

  if (!open) {
    return (
      <Button
        onClick={() => setOpen(true)}
        className="fixed bottom-4 right-4 z-50 rounded-full px-6 py-3 shadow-lg"
        aria-label="Open insurance advisor"
      >
        💬 Advisor
      </Button>
    );
  }

  return (
    <Card className="fixed bottom-4 right-4 z-50 w-[360px] max-h-[80vh] flex flex-col shadow-xl border">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between">
          <CardTitle className="text-sm font-semibold">Insurance Advisor</CardTitle>
          <Button variant="ghost" size="sm" onClick={() => setOpen(false)} aria-label="Close">
            ✕
          </Button>
        </div>
      </CardHeader>

      <CardContent className="flex-1 overflow-y-auto space-y-3 text-sm">
        {/* Chat messages */}
        <div className="space-y-2 max-h-[200px] overflow-y-auto pr-1">
          {messages.map((m, i) => (
            <div
              key={i}
              className={`rounded-lg px-3 py-2 ${
                m.role === "user"
                  ? "bg-primary text-primary-foreground ml-8"
                  : "bg-muted mr-8"
              }`}
            >
              <p className="text-xs leading-relaxed whitespace-pre-wrap">{m.text}</p>
              {m.estimates && m.estimates.length > 0 && (
                <div className="mt-2 space-y-1">
                  {m.estimates.map(e => (
                    <div key={e.productCode} className="text-xs border rounded px-2 py-1">
                      <strong>{e.productName}</strong>
                      <div>Premium: {formatKobo(e.premiumKobo)}</div>
                      <div className="text-[10px] opacity-70">{e.disclaimer}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
          <div ref={messagesEndRef} />
        </div>

        {/* Input */}
        <div className="flex gap-2">
          <Input
            value={inputText}
            onChange={e => setInputText(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                sendMessage();
              }
            }}
            placeholder="Ask about insurance..."
            className="flex-1 text-sm"
            maxLength={1000}
          />
          <Button size="sm" onClick={sendMessage} disabled={adviseMutation.isPending}>
            Send
          </Button>
        </div>

        {/* Estimate section */}
        <div className="border-t pt-2 space-y-2">
          <div className="text-xs font-semibold text-muted-foreground">Quick Estimate</div>
          <div className="flex gap-2">
            <Input
              placeholder="Product code"
              value={estimateProductCode}
              onChange={e => setEstimateProductCode(e.target.value)}
              className="text-xs flex-1"
            />
            <Input
              placeholder="Sum insured"
              type="number"
              value={estimateSumInsured}
              onChange={e => setEstimateSumInsured(e.target.value)}
              className="text-xs w-28"
            />
            <Input
              placeholder="Age"
              type="number"
              value={estimateAge}
              onChange={e => setEstimateAge(e.target.value)}
              className="text-xs w-16"
            />
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={runEstimate}
            disabled={estimateQuery.isFetching}
            className="w-full text-xs"
          >
            {estimateQuery.isFetching ? "Calculating..." : "Get Estimate"}
          </Button>
          {estimateResult && (
            <div className="bg-muted rounded px-2 py-1 text-xs space-y-1">
              <div className="font-semibold">{estimateResult.productName}</div>
              <div>Premium: {formatKobo(estimateResult.premiumKobo)}</div>
              <div className="opacity-70">{estimateResult.disclaimer}</div>
            </div>
          )}
        </div>

        {/* Lead form toggle */}
        <div className="border-t pt-2">
          {!showLeadForm ? (
            <Button
              size="sm"
              variant="ghost"
              className="w-full text-xs"
              onClick={() => setShowLeadForm(true)}
            >
              Register interest →
            </Button>
          ) : (
            <div className="space-y-2">
              <div className="text-xs font-semibold text-muted-foreground">Register Interest</div>
              <Input
                placeholder="Your name"
                value={leadName}
                onChange={e => setLeadName(e.target.value)}
                className="text-xs"
              />
              <Input
                placeholder="Phone (+234... or 0...)"
                value={leadPhone}
                onChange={e => setLeadPhone(e.target.value)}
                className="text-xs"
              />
              <Input
                placeholder="Product of interest"
                value={leadProduct}
                onChange={e => setLeadProduct(e.target.value)}
                className="text-xs"
              />
              <label className="flex items-start gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={leadConsent}
                  onChange={e => setLeadConsent(e.target.checked)}
                  className="mt-0.5"
                />
                <span>I consent to be contacted about insurance products.</span>
              </label>
              <div className="flex gap-2">
                <Button size="sm" className="flex-1 text-xs" onClick={submitLead} disabled={captureLeadMutation.isPending}>
                  {captureLeadMutation.isPending ? "Submitting..." : "Submit"}
                </Button>
                <Button size="sm" variant="ghost" className="text-xs" onClick={() => setShowLeadForm(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
