// The root filesystem location
export const diskImageUrl = "/disk-images/alpine_wine_runner.ext2";
// The root filesystem backend type
export const diskImageType = "bytes";
// Print an introduction message about the technology
export const printIntro = false;
// Is a graphical display needed
export const needsDisplay = true;
// Executable full path (Required)
export const cmd = "/usr/local/bin/webvm-bootstrap";
// Arguments, as an array (Required)
export const args = [];
// Optional extra parameters
export const opts = {
	// Environment variables
	env: ["HOME=/home/user", "TERM=xterm", "USER=user", "SHELL=/bin/sh", "EDITOR=vi", "DISPLAY=:0", "LANG=en_US.UTF-8", "LC_ALL=en_US.UTF-8"],
	// Current working directory
	cwd: "/home/user",
	// User id
	uid: 1000,
	// Group id
	gid: 1000
};
