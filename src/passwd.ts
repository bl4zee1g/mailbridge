export {};
// Usage: bun src/passwd.ts  -> prompts for a password and prints MAIL_PASSWORD_HASH=...
const pw = process.argv[2] ?? prompt("New mail password:") ?? "";
if (pw.length < 12) {
	console.error("use at least 12 characters (this server is exposed to the internet)");
	process.exit(1);
}
console.log(`MAIL_PASSWORD_HASH='${await Bun.password.hash(pw)}'`);
