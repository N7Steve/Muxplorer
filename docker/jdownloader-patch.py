#!/usr/bin/env python3
"""Patch JDownloader standalone sources before compilation for Muxplorer headless integration.

1. Enables Cloudflare Turnstile, CutCaptcha v1/v2, reCAPTCHA v3 Enterprise, Altcha and POW
   in JDownloader's Remote/Local Captcha API solver (CaptchaAPISolver & service).
2. Adds rawtoken API serialization and answer parsing to CloudflareTurnstileChallenge and
   CutCaptchaChallenge so Muxplorer and its browser extension can solve them interactively.
3. Enforces an ephemeral X-Muxplorer-Token header on DeprecatedAPIServer when
   -Dmuxplorer.jd.token is set.
"""

from pathlib import Path


def replace_exact(path: Path, target: str, replacement: str) -> None:
    text = path.read_text(encoding="utf-8")
    if target not in text:
        raise RuntimeError(f"Patch target not found in {path}")
    path.write_text(text.replace(target, replacement, 1), encoding="utf-8")


def main() -> None:
    src = Path("/build/jd/trunk/src")

    # 1. CaptchaAPISolver: support Turnstile, CutCaptcha, Altcha, POW, and Enterprise reCAPTCHA
    solver_path = src / "org/jdownloader/api/captcha/CaptchaAPISolver.java"
    replace_exact(
        solver_path,
        """    @Override
    public ChallengeVetoReason getUnsupportedReason(final Challenge<?> c) {
        /* Always ask the super class first, then check the solver specific things. */
        final ChallengeVetoReason superVeto = super.getUnsupportedReason(c);
        if (superVeto != ChallengeVetoReason.NONE) {
            return superVeto;
        }
        if (BrowserSolver.isSpecialReCaptchaEnterpriseChallenge(c)) {
            /* Special false case */
            return ChallengeVetoReason.UNSUPPORTED_FOR_INTERNAL_SPECIAL_REASONS;
        }
        /* No veto = Given challenge can be solved by this solver. */
        return ChallengeVetoReason.NONE;
    }""",
        """    @Override
    public ChallengeVetoReason getUnsupportedReason(final Challenge<?> c) {
        final ChallengeVetoReason superVeto = super.getUnsupportedReason(c);
        if (superVeto != ChallengeVetoReason.NONE) {
            return superVeto;
        }
        return ChallengeVetoReason.NONE;
    }""",
    )
    replace_exact(
        solver_path,
        """                CAPTCHA_TYPE.RECAPTCHA_V2_INVISIBLE,
                CAPTCHA_TYPE.HCAPTCHA);""",
        """                CAPTCHA_TYPE.RECAPTCHA_V2_INVISIBLE,
                CAPTCHA_TYPE.RECAPTCHA_V3_ENTERPRISE,
                CAPTCHA_TYPE.HCAPTCHA,
                CAPTCHA_TYPE.CLOUDFLARE_TURNSTILE,
                CAPTCHA_TYPE.CUTCAPTCHA_V1,
                CAPTCHA_TYPE.CUTCAPTCHA_V2,
                CAPTCHA_TYPE.ALTCHA,
                CAPTCHA_TYPE.POW_CAPTCHA);""",
    )

    # 2. CaptchaAPIManualRemoteSolverService: matching supported types
    service_path = src / "org/jdownloader/api/captcha/CaptchaAPIManualRemoteSolverService.java"
    replace_exact(
        service_path,
        """        types.add(CAPTCHA_TYPE.RECAPTCHA_V2);
        return types;""",
        """        types.add(CAPTCHA_TYPE.RECAPTCHA_V2);
        types.add(CAPTCHA_TYPE.CLOUDFLARE_TURNSTILE);
        types.add(CAPTCHA_TYPE.CUTCAPTCHA_V1);
        types.add(CAPTCHA_TYPE.CUTCAPTCHA_V2);
        types.add(CAPTCHA_TYPE.ALTCHA);
        types.add(CAPTCHA_TYPE.POW_CAPTCHA);
        return types;""",
    )

    # 3. CloudflareTurnstileChallenge: rawtoken storable + parseAPIAnswer
    turnstile_path = (
        src / "org/jdownloader/captcha/v2/challenge/cloudflareturnstile/CloudflareTurnstileChallenge.java"
    )
    replace_exact(
        turnstile_path,
        """import org.jdownloader.captcha.v2.AbstractResponse;
import org.jdownloader.captcha.v2.ValidationResult;
import org.jdownloader.captcha.v2.solver.browser.AbstractBrowserChallenge;""",
        """import org.appwork.storage.Storable;
import org.appwork.utils.StringUtils;
import org.jdownloader.captcha.v2.AbstractResponse;
import org.jdownloader.captcha.v2.ChallengeSolver;
import org.jdownloader.captcha.v2.ValidationResult;
import org.jdownloader.captcha.v2.solver.browser.AbstractBrowserChallenge;
import org.jdownloader.captcha.v2.solver.browser.BrowserResponse;""",
    )
    replace_exact(
        turnstile_path,
        """    @Override
    protected String getCaptchaNameSpace() {
        return "turn";
    }""",
        """    public static class TurnstileAPIStorable implements Storable, AbstractBrowserChallengeAPIStorable {
        private String siteKey;
        private String siteUrl;
        private String contextUrl;
        private String type = "cloudflareturnstile";

        public TurnstileAPIStorable(/* Storable */) {
        }

        public String getSiteKey() {
            return siteKey;
        }

        public void setSiteKey(String siteKey) {
            this.siteKey = siteKey;
        }

        public String getSiteUrl() {
            return siteUrl;
        }

        public void setSiteUrl(String siteUrl) {
            this.siteUrl = siteUrl;
        }

        public String getContextUrl() {
            return contextUrl;
        }

        public void setContextUrl(String contextUrl) {
            this.contextUrl = contextUrl;
        }

        public String getType() {
            return type;
        }

        public void setType(String type) {
            this.type = type;
        }
    }

    @Override
    public Object getAPIStorable(String format) throws Exception {
        final TurnstileAPIStorable ret = new TurnstileAPIStorable();
        ret.setSiteKey(getSiteKey());
        final String url = getSiteUrl(this);
        ret.setSiteUrl(url);
        final String host = getPlugin() != null ? getPlugin().getHost() : null;
        final String protocol = StringUtils.startsWithCaseInsensitive(url, "http://") ? "http://" : "https://";
        ret.setContextUrl(host != null ? protocol + host : url);
        return ret;
    }

    @Override
    public AbstractResponse<String> parseAPIAnswer(String result, String resultFormat, ChallengeSolver<?> solver) {
        if (StringUtils.isEmpty(result)) {
            return null;
        }
        return new BrowserResponse(this, solver, result);
    }

    @Override
    protected String getCaptchaNameSpace() {
        return "turn";
    }""",
    )

    # 4. CutCaptchaChallenge: rawtoken storable + parseAPIAnswer
    cut_path = src / "org/jdownloader/captcha/v2/challenge/cutcaptcha/CutCaptchaChallenge.java"
    replace_exact(
        cut_path,
        """import org.jdownloader.captcha.v2.AbstractResponse;
import org.jdownloader.captcha.v2.ValidationResult;
import org.jdownloader.captcha.v2.solver.browser.AbstractBrowserChallenge;
import org.jdownloader.captcha.v2.solver.browser.BrowserReference;""",
        """import org.appwork.storage.Storable;
import org.jdownloader.captcha.v2.AbstractResponse;
import org.jdownloader.captcha.v2.ChallengeSolver;
import org.jdownloader.captcha.v2.ValidationResult;
import org.jdownloader.captcha.v2.solver.browser.AbstractBrowserChallenge;
import org.jdownloader.captcha.v2.solver.browser.BrowserReference;
import org.jdownloader.captcha.v2.solver.browser.BrowserResponse;""",
    )
    replace_exact(
        cut_path,
        """    public boolean isV2() {
        return looksLikeNewSiteKey(siteKey);
    }""",
        """    public boolean isV2() {
        return looksLikeNewSiteKey(siteKey);
    }

    public static class CutCaptchaAPIStorable implements Storable, AbstractBrowserChallengeAPIStorable {
        private String siteKey;
        private String apiKey;
        private String siteUrl;
        private String contextUrl;
        private String type;

        public CutCaptchaAPIStorable(/* Storable */) {
        }

        public String getSiteKey() {
            return siteKey;
        }

        public void setSiteKey(String siteKey) {
            this.siteKey = siteKey;
        }

        public String getApiKey() {
            return apiKey;
        }

        public void setApiKey(String apiKey) {
            this.apiKey = apiKey;
        }

        public String getSiteUrl() {
            return siteUrl;
        }

        public void setSiteUrl(String siteUrl) {
            this.siteUrl = siteUrl;
        }

        public String getContextUrl() {
            return contextUrl;
        }

        public void setContextUrl(String contextUrl) {
            this.contextUrl = contextUrl;
        }

        public String getType() {
            return type;
        }

        public void setType(String type) {
            this.type = type;
        }
    }

    @Override
    public Object getAPIStorable(String format) throws Exception {
        final CutCaptchaAPIStorable ret = new CutCaptchaAPIStorable();
        ret.setSiteKey(getSiteKey());
        ret.setApiKey(getApiKey());
        ret.setType(isV2() ? "cutcaptchav2" : "cutcaptchav1");
        final String url = getSiteUrl(this);
        ret.setSiteUrl(url);
        final String host = getPlugin() != null ? getPlugin().getHost() : null;
        final String protocol = StringUtils.startsWithCaseInsensitive(url, "http://") ? "http://" : "https://";
        ret.setContextUrl(host != null ? protocol + host : url);
        return ret;
    }

    @Override
    public AbstractResponse<String> parseAPIAnswer(String result, String resultFormat, ChallengeSolver<?> solver) {
        if (StringUtils.isEmpty(result)) {
            return null;
        }
        return new BrowserResponse(this, solver, result);
    }""",
    )

    # 5. DeprecatedAPIServer: enforce X-Muxplorer-Token header when configured
    server_path = src / "org/jdownloader/api/DeprecatedAPIServer.java"
    replace_exact(
        server_path,
        """        HashMap<String, String> mandatory = new HashMap<String, String>();
        HashMap<String, String> forbidden = new HashMap<String, String>();
        HeaderValidationRules header = new HeaderValidationRules(mandatory, forbidden);""",
        """        HashMap<String, String> mandatory = new HashMap<String, String>();
        final String muxToken = System.getProperty("muxplorer.jd.token");
        if (StringUtils.isNotEmpty(muxToken)) {
            mandatory.put("X-Muxplorer-Token", "^" + Pattern.quote(muxToken) + "$");
        }
        HashMap<String, String> forbidden = new HashMap<String, String>();
        HeaderValidationRules header = new HeaderValidationRules(mandatory, forbidden);""",
    )


if __name__ == "__main__":
    main()
