'use strict';
// Starts the window server (src/server/live-view.js) for the documentation screenshots with neutral machine facts, so no real
// host name, account name or network address can reach a picture. capture.js sets the environment (state folder, fake CLIs).
//   node demo-server.js <port>
const os = require('os'), path = require('path');
const HOME = process.env.USERPROFILE;
os.hostname = () => 'DEMO-PC';
os.userInfo = () => ({ username: 'demo', uid: -1, gid: -1, shell: null, homedir: HOME });
os.homedir = () => HOME;
os.networkInterfaces = () => ({
  'Wi-Fi': [{ address: '192.0.2.20', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '192.0.2.20/24' }],
  'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }]
});
process.env.AGENT_CHAT_SANDBOX_DISABLE = '1';
process.env.AGENTCHAT_RELEASE_CHECK = '0';
process.env.COMPUTERNAME = 'DEMO-PC';
process.env.USERNAME = 'demo';
process.env.USERDOMAIN = 'DEMO-PC';
const port = process.argv[2] || '47881';
const src = path.join(__dirname, '..', '..', 'src');
// A fresh database takes its project groups from projects.local.json in the program folder (src/projects/local-seed.js), which
// may hold this PC's own projects. None of those belong in a demo: the seed file is pointed at one that does not exist.
process.env.AGENTCHAT_PROJECTS_SEED = path.join(__dirname, 'no-project-seed.json'); // a file that does not exist: no developer projects
const file = path.join(src, 'server', 'live-view.js');
process.argv = [process.execPath, file, port];
require(file);
